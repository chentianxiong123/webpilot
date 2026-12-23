/**
 * 统一日志出口：CLI（serve）里 `setLogger` 打开，库代码只管调 `log`。
 * 默认静默，测试不受影响。
 */
let sink: ((line: string) => void) | null = null;

export function setLogger(fn: ((line: string) => void) | null): void {
  sink = fn;
}

export function log(line: string): void {
  if (sink) sink(line);
}
