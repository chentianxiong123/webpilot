export class WebPilotError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WebPilotError";
    this.code = code;
  }
}

export class ProtocolError extends WebPilotError {
  constructor(message: string) {
    super("PROTOCOL", message);
    this.name = "ProtocolError";
  }
}

export class ToolError extends WebPilotError {
  constructor(message: string) {
    super("TOOL", message);
    this.name = "ToolError";
  }
}

export class BrowserError extends WebPilotError {
  constructor(message: string) {
    super("BROWSER", message);
    this.name = "BrowserError";
  }
}

export class SessionLostError extends WebPilotError {
  constructor(message: string) {
    super("SESSION_LOST", message);
    this.name = "SessionLostError";
  }
}

export class CaptchaError extends WebPilotError {
  constructor(message: string) {
    super("CAPTCHA", message);
    this.name = "CaptchaError";
  }
}

export class RateLimitError extends WebPilotError {
  /** 剩余秒数（当前只有每日轮次护栏会用到）。 */
  readonly retryAfterS?: number | undefined;
  constructor(message: string, retryAfterS?: number) {
    super("RATE_LIMIT", message);
    this.name = "RateLimitError";
    this.retryAfterS = retryAfterS;
  }
}

export class SelectorError extends WebPilotError {
  constructor(message: string) {
    super("SELECTOR_MISS", message);
    this.name = "SelectorError";
  }
}

export class LoginExpiredError extends WebPilotError {
  constructor(message: string) {
    super("NOT_LOGGED_IN", message);
    this.name = "LoginExpiredError";
  }
}

export class UploadError extends WebPilotError {
  constructor(message: string) {
    super("UPLOAD_FAILED", message);
    this.name = "UploadError";
  }
}
