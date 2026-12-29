import { readFile } from "node:fs/promises";
import path from "node:path";

// Import History is a development-only page. Use its installed PDF.js version.
export async function GET() {
  if (process.env.NODE_ENV === "production") return new Response(null, {status:404});
  const source = await readFile(path.join(process.cwd(),"node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),"utf8");
  return new Response(source,{headers:{"Content-Type":"text/javascript; charset=utf-8"}});
}
