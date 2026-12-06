export interface DartSupplyFiling {
  receiptId: string;
  issuer: string;
  title: string;
  publishedAt: string;
  url: string;
}

export interface DartSupplyDisclosure extends DartSupplyFiling {
  documentUrl: string;
  passages: string[];
  counterparties: string[];
}
