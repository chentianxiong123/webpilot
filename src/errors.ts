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
