import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, createReadStream, openSync, readSync, closeSync } from "node:fs";
import { resolve, dirname, relative, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const now = () => new Date().toISOString();
export const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
export const hashText = (s: string) => createHash("sha256").update(s).digest("hex");
export function writeJson(p: string, value: unknown) {
  mkdirSync(dirname(p), {recursive: true});
  const tmp = p + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, p);
}
export const finite = (x: unknown, name: string) => {
  if (typeof x !== "number" || !Number.isFinite(x)) throw new Error("Invalid " + name);
  return x;
};
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max,n));
export function pathInside(root: string, rel: string, checkExists = true) {
  const base = realpathSync(root);
  if (typeof rel !== "string" || !rel || isAbsolute(rel)) throw new Error("Relative path required");
  let path = resolve(base, rel);
  const verify = (p: string) => {
    const r = relative(base,p);
    if (r === ".." || r.startsWith("../") || r.startsWith("..\\") || isAbsolute(r)) throw new Error("Path escapes evidence directory");
  };
  verify(path);
  if (checkExists) { path = realpathSync(path); verify(path); }
  return path;
}
export function createDir(path: string) {
  path = resolve(path);
  if (existsSync(path)) throw new Error("Refusing existing output: " + path);
  mkdirSync(dirname(path), {recursive:true});
  mkdirSync(path);
  return path;
}
export function filePath(path: string) {
  const p = realpathSync(resolve(path));
  if (!statSync(p).isFile()) throw new Error("Not a regular file: " + p);
  return p;
}
export async function hashFile(p: string) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(p)) h.update(chunk);
  return h.digest("hex");
}
export function hashHead(p: string) {
  const fd = openSync(p,"r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(statSync(p).size,64*1024*1024));
    const read = readSync(fd,buf,0,buf.length,0);
    return createHash("sha256").update(buf.subarray(0,read)).digest("hex");
  } finally { closeSync(fd); }
}
export function findRea() {
  const candidate = process.env.REA_VIDEO_BIN || join(ROOT,"../rea-video/run-rea-video.sh");
  if (existsSync(candidate)) return resolve(candidate);
  return process.env.REA_VIDEO_BIN || "rea-video";
}
export function findPython() {
  const candidate = process.env.OMV_PYTHON || join(ROOT,"../rea-video/.venv/bin/python");
  return existsSync(candidate) ? resolve(candidate) : (process.env.OMV_PYTHON || "python3");
}
export async function run(cmd: string, args: string[], options: {cwd?: string, timeout?: number, log?: string, signal?: AbortSignal} = {}) {
  if(options.signal?.aborted) throw new Error("Cancelled");
  return new Promise<{stdout:string,stderr:string}>((ok,fail)=>{
    const child = spawn(cmd,args,{cwd:options.cwd||ROOT,stdio:["ignore","pipe","pipe"],shell:false,env:process.env});
    let stdout="",stderr="", timedOut=false, aborted=false;
    const append=(s:string,b:Buffer)=> (s+b.toString()).slice(-1024*1024);
    child.stdout.on("data", b=>stdout=append(stdout,b));
    child.stderr.on("data", b=>stderr=append(stderr,b));
    let killTimer: ReturnType<typeof setTimeout>|undefined;
    const stop = ()=> { child.kill("SIGTERM"); killTimer=setTimeout(()=>child.kill("SIGKILL"),3000); };
    const onAbort=()=>{aborted=true;stop();};
    options.signal?.addEventListener("abort",onAbort,{once:true});
    const timer=setTimeout(()=>{timedOut=true;stop();},options.timeout||30*60_000);
    const cleanup=()=>{clearTimeout(timer); if(killTimer) clearTimeout(killTimer); options.signal?.removeEventListener("abort",onAbort);};
    child.on("error",e=>{cleanup();fail(e);});
    child.on("close",(code)=>{
      cleanup();
      if(options.log){mkdirSync(dirname(options.log),{recursive:true});writeFileSync(options.log,stdout+"\n--- stderr ---\n"+stderr);}
      if(code===0&&!timedOut&&!aborted) ok({stdout,stderr});
      else fail(new Error(cmd+" failed ("+(timedOut?"timeout":aborted?"cancelled":code)+"): "+stderr.slice(-3000)));
    });
  });
}
export async function withLock<T>(root:string, fn:()=>Promise<T>) {
  const path=join(root,".lock");
  try {mkdirSync(path);} catch {throw new Error("Job locked: "+path+" (remove only after confirming no active job)");}
  try {return await fn();} finally {const {rmdirSync}=await import("node:fs"); rmdirSync(path);}
}

