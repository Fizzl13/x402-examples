export const EXTENSION: "sealed-delivery";
export const HEADER: "X-Sealed-Delivery";
export const MEDIA_TYPE: "application/x402-sealed+json";

export class SealedError extends Error {
  constructor(code: SealedError["code"], message: string, extra?: { response?: Response; paid?: boolean; redirectedTo?: string });
  /** unsupported: nothing was paid. not_sealed: paid, the plain answer is in `response`. */
  code: "unsupported" | "not_sealed" | "open_failed" | "key_swapped";
  response?: Response;
  /** true: a payment went with the request, so asking again may cost a second one. false: none was sent. */
  paid?: boolean;
  /** Paid, and a redirect ended here: this URL was paid for as well. */
  redirectedTo?: string;
}

export interface SealedRequest {
  /** The header to send with the paid request. */
  headers: { "X-Sealed-Delivery": string };
  /** Hex SHA-256 of the public key: what a seller's signed answer names as sealed_to. */
  sealedTo: string;
  /** Opens the answer; `request` is Fizzl Pay's `sealed_for`, or the method, target and payment header you sent. */
  open(body: unknown, request: { method?: string; target: string; paymentHeader?: string; payment_sha256?: string; redirected?: boolean }): Promise<any>;
}

export function createSealedRequest(options?: { seed?: Uint8Array }): Promise<SealedRequest>;
export function offersSealing(challenge: unknown): boolean;
export function sealFetch(
  baseFetch?: typeof globalThis.fetch,
  options?: { require?: boolean | ((url: string) => boolean) },
): typeof globalThis.fetch;
