import {
    BadRequestError,
    ConflictError,
    InternalServerError
} from "../errors/index.js";
import { logger } from "../logger/index.js";
import { AUTH_PROVIDERS, USER_ROLES, UserModel, type UserDocument } from "../models/user.js";
import type {
    IGoogleAuthProfile,
    IGoogleAuthResult,
    IGoogleAuthServiceDependencies
} from "../interfaces/auth/index.js";

type GoogleTokenPayload = {
    email?: string;
    name?: string;
    sub?: string;
    picture?: string;
    email_verified?: boolean;
};

const GOOGLE_INVALID_TOKEN_ERROR_PREFIXES = [
    "The verifyIdToken method requires an ID Token",
    "Wrong number of segments in token:",
    "Can't parse token envelope:",
    "Can't parse token payload",
    "No pem found for envelope:",
    "Invalid token signature:",
    "No issue time in token:",
    "No expiration time in token:",
    "iat field using invalid format",
    "exp field using invalid format",
    "Expiration time too far in future:",
    "Token used too early,",
    "Token used too late,",
    "Invalid issuer,",
    "Wrong recipient,"
] as const;

function isGoogleInvalidTokenError(error: unknown): boolean {
    return error instanceof Error && GOOGLE_INVALID_TOKEN_ERROR_PREFIXES.some(
        (prefix) => error.message.startsWith(prefix)
    );
}

function createGoogleIdTokenVerifier(): (idToken: string) => Promise<IGoogleAuthProfile> {
    const googleClientId = process.env.GOOGLE_CLIENT_ID;

    if (!googleClientId) {
        throw new InternalServerError("GOOGLE_CLIENT_ID is required to verify Google sign-in");
    }

    return async (idToken: string) => {
        const googleAuthLibraryModule = "google-auth-library";
        const { OAuth2Client } = await import(googleAuthLibraryModule);
        const client = new OAuth2Client(googleClientId);

        let ticket;

        try {
            ticket = await client.verifyIdToken({
                idToken,
                audience: googleClientId
            });
        } catch (error) {
            if (isGoogleInvalidTokenError(error)) {
                throw new BadRequestError("Unable to verify the Google token");
            }
            throw error;
        }

        const payload = ticket.getPayload();

        if (!payload) {
            throw new BadRequestError("Unable to verify the Google token");
        }

        return mapTokenPayloadToProfile(payload);
    };
}

function mapTokenPayloadToProfile(payload: GoogleTokenPayload): IGoogleAuthProfile {
    const email = payload.email?.trim().toLowerCase();
    const name = payload.name?.trim();
    const authProviderUserId = payload.sub?.trim();

    if (!email || !name || !authProviderUserId) {
        throw new BadRequestError("Google token is missing required profile fields");
    }

    return {
        authProviderUserId,
        email,
        name,
        avatarUrl: payload.picture ?? undefined,
        emailVerified: Boolean(payload.email_verified)
    };
}

function normalizeGoogleUsername(value: string): string {
    return value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ".")
        .replace(/^\.+|\.+$/g, "");
}

async function createGoogleUsername(name: string, email: string): Promise<string> {
    const baseUsername = normalizeGoogleUsername(name) ||
        normalizeGoogleUsername(email.split("@", 1)[0]) ||
        "google.user";
    let username = baseUsername;
    let suffix = 2;

    while (await UserModel.exists({ username })) {
        username = `${baseUsername}.${suffix}`;
        suffix += 1;
    }

    return username;
}

export async function authenticateWithGoogle(
    idToken: string,
    dependencies: IGoogleAuthServiceDependencies = {}
): Promise<IGoogleAuthResult> {
    const verifyGoogleIdToken = dependencies.verifyGoogleIdToken ?? createGoogleIdTokenVerifier();

    if (!idToken.trim()) {
        throw new BadRequestError("idToken is required");
    }

    const profile: IGoogleAuthProfile = await verifyGoogleIdToken(idToken);
    const now = new Date();

    logger.info(
        { email: profile.email, authProviderUserId: profile.authProviderUserId },
        "Verified Google id token, resolving user"
    );

    // Fetch up to 2 matches to detect ambiguous identity states
    const matchingUsers = await UserModel.find({
        $or: [
            {
                authProvider: AUTH_PROVIDERS.Google,
                authProviderUserId: profile.authProviderUserId
            },
            {
                email: profile.email
            }
        ]
    }).limit(2);

    let user: UserDocument;
    let isNewUser = false;

    if (matchingUsers.length === 0) {
        // Case 1: Brand new user
        user = await UserModel.create({
            role: USER_ROLES.Customer,
            email: profile.email,
            name: profile.name,
            username: await createGoogleUsername(profile.name, profile.email),
            authProvider: AUTH_PROVIDERS.Google,
            authProviderUserId: profile.authProviderUserId,
            avatarUrl: profile.avatarUrl,
            emailVerified: profile.emailVerified,
            lastLoginAt: now
        });
        isNewUser = true;
        logger.info({ userId: user._id.toString(), email: user.email }, "Created new Google user");
    } else if (matchingUsers.length === 1) {
        // Case 2: Unambiguous match
        const matchedUser = matchingUsers[0];

        // Fail fast if an existing account has this email but belongs to a different Google ID
        if (
            matchedUser.authProvider === AUTH_PROVIDERS.Google &&
            matchedUser.authProviderUserId !== profile.authProviderUserId
        ) {
            logger.warn(
                { email: profile.email },
                "Google auth rejected: email linked to a different Google account"
            );
            throw new ConflictError("Email is associated with a different Google account.");
        }

        matchedUser.authProvider = AUTH_PROVIDERS.Google;
        matchedUser.authProviderUserId = profile.authProviderUserId;
        matchedUser.email = profile.email;
        matchedUser.name = profile.name;
        matchedUser.username ??= await createGoogleUsername(profile.name, profile.email);
        matchedUser.avatarUrl = profile.avatarUrl;
        matchedUser.emailVerified = profile.emailVerified;
        matchedUser.lastLoginAt = now;
        user = await matchedUser.save();
        logger.info({ userId: user._id.toString(), email: user.email }, "Linked existing user to Google login");
    } else {
        // Case 3: Ambiguous match (1 user matched on email, 1 matched on Google ID)
        logger.warn(
            { email: profile.email, authProviderUserId: profile.authProviderUserId },
            "Google auth rejected: ambiguous identity match"
        );
        throw new ConflictError(
            "Ambiguous identity: multiple accounts match the provider ID and email."
        );
    }

    return { user, isNewUser };
}
