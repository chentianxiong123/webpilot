import assert from "node:assert/strict";
import test from "node:test";
import { PlaywrightChatPage } from "../src/chatpage.ts";
import { WebPilotError } from "../src/errors.ts";

const FENCE = String.fromCharCode(96).repeat(3);
const check = (text: string) => PlaywrightChatPage.assertAnswerComplete(text, "mock");
const isTruncated = (error: unknown): boolean => error instanceof WebPilotError && error.code === "ANSWER_TRUNCATED";

test("围栏成对：正常回答放行", () => {
  assert.doesNotThrow(() => check("结果：\n" + FENCE + "bash\nls\n" + FENCE));
  assert.doesNotThrow(() => check("先说明\n" + FENCE + "bash\nls\n" + FENCE + "\n再说一句"));
  assert.doesNotThrow(() => check("两个块：\n" + FENCE + "bash\nls\n" + FENCE + "\n" + FENCE + "read\n{}\n" + FENCE));
});

test("没有代码块的回答放行", () => {
  assert.doesNotThrow(() => check("就是一句普通的话"));
  assert.doesNotThrow(() => check(""));
  // 行内反引号不是围栏
  assert.doesNotThrow(() => check("用 `ls` 列目录"));
});

test("围栏不成对：明确报 ANSWER_TRUNCATED", () => {
  // 尾部被吃掉（真机那个坑：工具调用代码块被虚拟化截断）
  assert.throws(
    () => check("结果：\n" + FENCE + "bash\n{\"command\": \"ls\"}"),
    (error: unknown) => {
      assert.ok(error instanceof WebPilotError);
      assert.equal(error.code, "ANSWER_TRUNCATED");
      assert.match(error.message, /围栏不成对/);
      assert.match(error.message, /第 2 行/);
      return true;
    },
  );
  // 头部被吃掉（第一行就是收尾围栏）
  assert.throws(() => check("ls\n" + FENCE + "\n完"), isTruncated);
});

test("围栏前后带空格也算围栏", () => {
  assert.throws(() => check("  " + FENCE + "bash\nls"), isTruncated);
});

test("代码正文里出现围栏：按 markdown 规则算作收尾（成对即放行）", () => {
  const answer = FENCE + "markdown\n" + FENCE + "\n" + FENCE + "x\n" + FENCE;
  assert.doesNotThrow(() => check(answer));
});

test("heredoc 被站点渲染切块时接回去：三个 heredoc 都闭合，尾巴不留空代码块", () => {
  const f = (n: number) => String.fromCharCode(96).repeat(n);
  // 站点把一个大 bash 块切成了：bash 块 + 正文 + go 块 + 空 plaintext 块
  const answer = [
    "正在写文档。",
    "",
    f(4) + "bash",
    "cd /x && cat > docs/a.md <<'EOF'",
    "# 文档一",
    f(3) + "css",
    "font-family: PingFang SC;",
    f(3),
    "EOF",
    "cat > docs/b.md <<'EOF'",
    "# 文档二",
    "EOF",
    "cat > docs/c.md <<'EOF'",
    "# 文档三",
    f(4),
    "",
    "修复与防线：",
    f(3) + "go",
    "// 零错误",
    f(3),
    "EOF",
    "echo \"已生成3篇：\" && ls -1 docs/",
    f(3) + "plaintext",
    "",
    f(3),
  ].join("\n");
  const merged = PlaywrightChatPage.mergeUnterminatedHeredoc(answer);
  check(merged);
  assert.ok(merged.includes("\nEOF\n"), "EOF 保留");
  assert.ok(merged.includes("echo \"已生成3篇：\" && ls -1 docs/"), "结尾命令保留");
  assert.ok(!/plaintext\s*$/m.test(merged.trimEnd()), "尾巴的空代码块被去掉");
  assert.ok(merged.trimEnd().endsWith("ls -1 docs/") || merged.trimEnd().endsWith(f(4)), `尾巴：${JSON.stringify(merged.slice(-80))}`);
});

test("heredoc 已经闭合的回答一个字不动", () => {
  const answer = ["```bash", "cat > a.md <<'EOF'", "内容", "EOF", "```"].join("\n");
  assert.equal(PlaywrightChatPage.mergeUnterminatedHeredoc(answer), answer);
});

test("围栏配对按长度算：```` 里的 ``` 不提前收尾", () => {
  const answer = ["````bash", "cat > a.md <<'EOF'", "```css", "a{}", "```", "EOF", "````"].join("\n");
  check(answer);
});
