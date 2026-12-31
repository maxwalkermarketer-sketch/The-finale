const COMPILERS = { python: "python-3.14", js: "nodejs-24", c: "gcc-15", cpp: "g++-15" };
const MARK = "__TURING_WAIT__";
const hits = new Map(); // weak limit: resets when Netlify starts a new instance

// Make programs echo typed input and say when they need more (their input functions are wrapped).
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const C_IO = (eof, cpp) => `#line 1 "turing_io"
#include <stdio.h>
${cpp ? "#include <iostream>\n#include <ext/stdio_sync_filebuf.h>" : ""}
#ifdef __cplusplus
extern "C" {
#endif
extern long __read(int, void *, unsigned long);
extern long __write(int, const void *, unsigned long);
extern void _exit(int);
#ifdef __cplusplus
}
#endif
static long __tw_read(void *u, char *buf, unsigned long n) {
  unsigned long i = 0; (void)u; fflush(stdout);
  while (i < n && __read(0, buf + i, 1) == 1) if (buf[i++] == '\\n') break;
  if (i) __write(1, buf, i);
  else if (!${eof ? 1 : 0}) { __write(1, "${MARK}", ${MARK.length}); _exit(0); }
  return (long)i;
}
__attribute__((constructor)) static void __tw_init(void) {
  cookie_io_functions_t f = { __tw_read, 0, 0, 0 };
  FILE *in = fopencookie(0, "r", f);
  if (!in) return;
  stdin = in;
  setvbuf(stdout, 0, _IOLBF, 4096);
  ${cpp ? "static std::ios_base::Init init; static __gnu_cxx::stdio_sync_filebuf<char> sb(stdin); std::cin.rdbuf(&sb);" : ""}
}
${cpp ? "#define sync_with_stdio(x) sync_with_stdio(true)" : ""}
#line 1 "main.${cpp ? "cpp" : "c"}"
`;
const PY_IO = (code, eof) => `import sys, io, os, base64
class _TuringIn(io.TextIOBase):
    def readable(self): return True
    def readline(self, size=-1):
        sys.stdout.flush()
        line = sys.__stdin__.readline()
        if line:
            sys.stdout.write(line if line.endswith("\\n") else line + "\\n")
        elif not ${eof ? "True" : "False"}:
            sys.stdout.write("${MARK}"); sys.stdout.flush(); os._exit(0)
        return line
    def read(self, size=-1):
        return "".join(iter(self.readline, ""))
sys.stdin = _TuringIn()
exec(compile(base64.b64decode("${b64(code)}").decode(), "program.py", "exec"), {"__name__": "__main__"})
`;
const JS_IO = (eof) => `globalThis.prompt=(m="")=>{const fs=require("fs"),o=s=>fs.writeSync(1,s),b=Buffer.alloc(1),a=[];o(String(m));let n=0;while(true){try{n=fs.readSync(0,b,0,1)}catch(e){if(e.code==="EAGAIN")continue;n=0}if(!n||b[0]===10)break;a.push(b[0])}if(!n&&!a.length){if(${eof})return null;o("${MARK}");process.exit(0)}const t=Buffer.from(a).toString();o(t+"\\n");return t};`;
const wrapCode = (lang, code, eof) =>
  lang === "python" ? PY_IO(code, eof) : lang === "js" ? JS_IO(eof) + code : C_IO(eof, lang === "cpp") + code;

export default async (req, context) => {
  const reply = (status, stderr, stdout = "", exitCode = 1) => Response.json({ stdout, stderr, exitCode }, { status });
  if (req.method !== "POST") return reply(405, "Use POST.");

  const ip = context?.ip || "?";
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= 30) return reply(429, "Too many runs. Wait one minute.");
  hits.set(ip, [...recent, now]);

  const { language, code, input, eof } = (await req.json().catch(() => null)) || {};
  if (!Object.hasOwn(COMPILERS, language) || typeof code !== "string") return reply(400, "Bad request.");
  if (code.length > 20000) return reply(413, "Code is too long.");
  const key = process.env.ONLINECOMPILER_API_KEY;
  if (!key) return reply(500, "Server is missing ONLINECOMPILER_API_KEY.");

  try {
    const send = async (source) => {
    const r = await fetch("https://api.onlinecompiler.io/api/run-code-sync/", {
      method: "POST",
      headers: { Authorization: key, "Content-Type": "application/json" },
      body: JSON.stringify({ compiler: COMPILERS[language], code: source, input: typeof input === "string" ? input.slice(0, 5000) : "" }),
      signal: AbortSignal.timeout(35000),
    });
    const d = await r.json().catch(() => ({}));
    return { r, d };
    };
    let { r, d } = await send(wrapCode(language, code, !!eof));
    if (r.ok && String(d.error || "").includes("turing_io")) ({ r, d } = await send(code)); // wrapper unsupported: run plain
    if (!r.ok) return reply(r.status, `Compiler service error (${r.status}).`);
    const exit = d.exit_code ?? (d.status === "success" ? 0 : 1);
    const out = d.output || "";
    const needsInput = out.includes(MARK);
    let stderr = needsInput ? "" : d.error || (exit !== 0 ? `Run failed (${d.signal || d.status || exit}).` : "");
    if (language === "python") stderr = stderr.replace(/  File "[^\n]*", line \d+, in <module>\n\s+exec\(compile[^\n]*\n(\s*[\^~]+\n)?/, "");
    return Response.json({ stdout: out.split(MARK)[0], stderr, exitCode: needsInput ? 0 : exit, needsInput });
  } catch {
    return reply(502, "Could not reach the compiler service.");
  }
};

export const config = { path: "/api/run" };
