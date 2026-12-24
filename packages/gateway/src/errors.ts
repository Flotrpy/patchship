/** An error the CLI can show as it is. Never put secrets in the message. */
export class GatewayError extends Error {
  override name = "GatewayError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code, message: this.message },
      { status: this.status, headers: { "cache-control": "no-store" } },
    );
  }
}
