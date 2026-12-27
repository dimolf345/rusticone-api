import { randomUUID } from "node:crypto";

import type { IStoredProduct } from "../../../interfaces/products/product.interface.js";
import { ProductModel } from "../../../models/product.js";
import { UserModel, type UserDocument } from "../../../models/user.js";

type TestProductInput = Partial<
    Pick<
        IStoredProduct,
        | "basePrice"
        | "size"
        | "categories"
        | "available"
        | "productImages"
        | "description"
        | "suggestedQuantity"
        | "addons"
    >
> &
    Pick<IStoredProduct, "name">;

export async function createTestProduct({ name, ...overrides }: TestProductInput) {
    return ProductModel.create({
        name,
        basePrice: 10,
        size: [1],
        categories: ["Pizza"],
        available: true,
        productImages: [],
        description: "Test product",
        suggestedQuantity: 1,
        addons: [],
        ...overrides
    });
}

export async function createTestAdminUser(
    emailPrefix: string,
    namePrefix: string
): Promise<UserDocument> {
    const userId = randomUUID();

    return UserModel.create({
        role: "admin",
        name: `${namePrefix} ${userId}`,
        email: `${emailPrefix}${userId}@example.com`,
        username: `${emailPrefix}${userId}`,
        authProvider: "local",
        authProviderUserId: `${emailPrefix}${userId}`,
        password: "secure-password",
        emailVerified: true
    });
}
