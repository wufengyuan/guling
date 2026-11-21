export type DomainErrorCode = 'unauthenticated' | 'forbidden' | 'not-found' | 'conflict' | 'invalid' | 'locked' | 'rate-limited' | 'unavailable' | 'too-large' | 'integrity' | 'unprocessable';

const STATUS: Record<DomainErrorCode, number> = { unauthenticated: 401, forbidden: 403, 'not-found': 404, conflict: 409, invalid: 400, locked: 423, 'rate-limited': 429, unavailable: 503, 'too-large': 413, integrity: 500, unprocessable: 422 };

/** Typed domain error; `message` is Chinese and safe to show to users. */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly status: number;
  /** A more specific error code for clients (registered in OpenAPI); defaults to `code`. */
  readonly publicCode: string;
  /** Safe-to-show details (e.g. the spaces a change affects). */
  readonly details: string[] | undefined;
  constructor(code: DomainErrorCode, message: string, options?: { cause?: unknown; publicCode?: string; details?: string[] }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'DomainError';
    this.code = code;
    this.status = STATUS[code];
    this.publicCode = options?.publicCode ?? code;
    this.details = options?.details;
  }
}
