/**
 * An answer sandboxd gives with a status of its own: `code` (and `details`) are what the control plane
 * words for people; the message is English, for logs. A bad request is the caller's mistake, never a
 * failure of the node.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }
}
