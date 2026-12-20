// The refusal of a Management API operation: its status, code and details, answered as
// `{ error }` (docs/adr/0025).
export class ManageError extends Error {
  override name = 'ManageError';
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
