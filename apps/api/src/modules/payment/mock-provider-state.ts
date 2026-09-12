export type MockProviderStatus = "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

export interface MockProviderStateRow {
  providerAccountId: string;
  providerPaymentId: string;
  status: MockProviderStatus;
  amountPaise: bigint;
}

export interface MockProviderStatePort {
  put(row: MockProviderStateRow): Promise<void>;
  get(
    providerAccountId: string,
    providerPaymentId: string,
  ): Promise<MockProviderStateRow | null>;
}
