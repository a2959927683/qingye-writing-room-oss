import fs from "node:fs";
import { join, resolve, basename, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
const [build, nodeDir, nsis, channel] = process.argv.slice(2);
if (!["online","local"].includes(channel)) throw Error("Unknown packaging channel");
const app = join(build, "app"), here = import.meta.dirname, notices = join(app,"notices");
const utf8 = p => fs.readFileSync(p,"utf8");
const load = p => JSON.parse(utf8(p));
const save = (p,s) => fs.writeFileSync(p,s);
const sha = s => createHash("sha256").update(s).digest("hex");
const copy = (a,b,filter) => fs.cpSync(a,b,{ recursive: true, filter });
const lock = load(join(here,"sources.lock.json"));
if (process.platform !== "win32" || process.arch !== "x64" || process.version !== "v24.24.0") throw Error("Expected Windows x64 pinned Node");
fs.mkdirSync(notices, {recursive:true});
copy("dist",join(app,"dist"));
copy(join(nodeDir,"node.exe"),join(app,"runtime","node.exe"));
copy(join(nodeDir,"LICENSE"),join(notices,"Node-LICENSE.txt"));
copy(join(nsis,"COPYING"),join(notices,"NSIS-COPYING.txt"));
copy("LICENSE",join(app,"LICENSE.txt"));
copy("THIRD_PARTY_NOTICES.md",join(notices,"THIRD_PARTY_NOTICES.md"));
copy("package-lock.json",join(notices,"package-lock.json"));
copy(join(here,"sources.lock.json"),join(notices,"sources.lock.json"));
copy(join(here,"Usage-zh.txt"),join(app,"使用说明.txt"));
copy(join(here,"SOURCES.md"),join(notices,"SOURCES.md"));
save(join(app,"package.json"),JSON.stringify({name:"qingye-writing-room",version:load("package.json").version,private:true,type:"module"}));
const start = utf8("start.mjs").replace("./server/src/index.ts","./server/src/index.js");
if (!start.includes("./server/src/index.js")) throw Error("Unexpected application entry point");
save(join(app,"start.mjs"),start);

const packages = load("package-lock.json").packages;
const runtime = new Set();
function collect(name,parent="",optional=false) {
  let from = parent, path;
  while (true) {
    path = (from ? from+"/" : "") + "node_modules/" + name;
    if (packages[path] && fs.existsSync(join(path,"package.json"))) break;
    if (!from) {
      if (optional) return;
      throw Error("Missing "+name+" from "+parent);
    }
    from = from.split("/node_modules/").slice(0,-1).join("/node_modules/");
  }
  if (runtime.has(path)) return;
  runtime.add(path);
  const m = load(join(path,"package.json"));
  for (const key of Object.keys(m.dependencies||{})) collect(key,path);
  for (const key of Object.keys(m.optionalDependencies||{})) collect(key,path,true);
  for (const key of Object.keys(m.peerDependencies||{})) collect(key,path,!!m.peerDependenciesMeta?.[key]?.optional);
}
for (const name of ["@hono/node-server","hono","@earendil-works/pi-agent-core","@earendil-works/pi-ai"]) collect(name);
const extra = {
  pi:["LICENSE-pi.txt","0457f5bcec3b3b211605dfb5d1a49042fd638f3686a410fe099c24a25af13c48"],
  webhooks:["LICENSE-webhooks.txt","7fc0e108ffa3c85ff70f06077588445b16a564da88aa4f4905dc3b3636a75536"]
};
for(const [name,[file,hash]] of Object.entries(extra)) {
  const raw = utf8(join(here,"licenses",file)).replaceAll("\r\n","\n");
  if (sha(raw)!==hash) throw Error("License checksum mismatch "+file);
  extra[name]=raw;
}
const table = [], terms = [];
for (const [dir,p] of Object.entries(packages)) {
  if(!dir || !fs.existsSync(join(dir,"package.json"))) continue;
  const m = load(join(dir,"package.json"));
  if(m.version!==p.version) throw Error("Installed dependency mismatch "+dir);
  const name = m.name;
  if (runtime.has(dir)) {
    copy(dir,join(app,dir),src=>{
      if (basename(src)==="node_modules") return false; // nested packages are copied from the lock graph
      if (fs.lstatSync(src).isSymbolicLink()) throw Error("Unexpected dependency symlink");
      // Archives sometimes contain their own test runners or editor history; neither belongs to the runtime.
      if (/^(?:__tests__|tests?|fixtures?|browser-test|system-test|\.history)$|^test[._-]|\.test[.]/i.test(basename(src))) return false;
      return !/(\.d\.(?:ts|mts|cts)|\.map|\.tsbuildinfo)$/i.test(src);
    });
  }
  let origin = "npm archive", bodies = [];
  for (const f of fs.readdirSync(dir).filter(s=>/^(?:licen[sc]e|notice|copying|copyright|unlicense)(?:[ ._-]|$)/i.test(s))) {
    if(fs.statSync(join(dir,f)).isFile()) bodies.push(f+"\n"+utf8(join(dir,f)));
  }
  if (!bodies.length) {
    let other;
    if (name.startsWith("@aws-sdk/")) other = "@aws-sdk/core/LICENSE";
    if (name.startsWith("@esbuild/")) other = "esbuild/LICENSE.md";
    if (name.startsWith("@rollup/")) other = "rollup/LICENSE.md";
    if (name==="react-compiler-runtime") other = "react/LICENSE";
    if (name==="proxy-agent-negotiate") other = "https-proxy-agent/LICENSE";
    if (other) {
      origin = "same upstream project / license text: "+other;
      bodies.push(utf8(join("node_modules",other)));
    } else if (name.startsWith("@earendil-works/")) {
      origin = "https://raw.githubusercontent.com/earendil-works/pi/v1.4.0/LICENSE"; bodies.push(extra.pi);
    } else if (name==="standardwebhooks") {
      origin = "https://raw.githubusercontent.com/standard-webhooks/standard-webhooks/main/libraries/javascript/LICENSE";
      bodies.push(extra.webhooks);
    } else if (name==="data-uri-to-buffer") {
      const readme = utf8(join(dir,fs.readdirSync(dir).find(f=>/^README/i.test(f))));
      const i = readme.indexOf("(The MIT License)");
      if(i<0) throw Error("License not found for "+name);
      origin="npm README"; bodies.push(readme.slice(i));
    } else throw Error("Missing license text for "+name);
  }
  const repo = typeof m.repository==="string" ? m.repository : m.repository?.url;
  table.push({name,version:m.version,location:dir,license:m.license,source:repo,archive:p.resolved,integrity:p.integrity,notice:origin,role:runtime.has(dir)?"server":"frontend/build"});
  terms.push("==== "+name+"@"+m.version+" | "+m.license+" | "+origin+" ====\n"+bodies.join("\n"));
}
save(join(notices,"packages.json"),JSON.stringify(table,null,2));
save(join(notices,"npm-licenses.txt"),terms.join("\n\n"));
// Git binaries are installed by the end user's own HTTPS request in online mode. Only paths are compiled into NSIS.
const gitTree = channel === "online" ? join(build,"git-cleanup-inventory") : join(app,"runtime","git");
const treeRows = [];
for (const name of fs.readdirSync(gitTree,{recursive:true})) {
  const file = join(gitTree,name), st = fs.lstatSync(file);
  if (st.isSymbolicLink()) throw Error("Unexpected Git symlink");
  if (st.isFile()) treeRows.push([name.replaceAll("\\","/"),st.size,sha(fs.readFileSync(file))].join("\t"));
}
if (sha(treeRows.sort().join("\n")) !== lock.git.treeSha256) throw Error("Unexpected extracted MinGit file tree");
console.log("Channel",channel,"verified MinGit inventory",treeRows.length,"files",lock.git.treeSha256);
const roots = [[app,""]];
if (channel === "online") roots.push([gitTree,join("runtime","git")]);
const files = ["Qingye.exe",".qingye-payload"], dirs=[];
if (channel === "online") dirs.push(join("runtime","git"));
for (const [root,prefix] of roots) for (const child of fs.readdirSync(root,{recursive:true})) {
  const file = join(root,child), name = join(prefix,child), st=fs.lstatSync(file);
  if(st.isSymbolicLink() || /[\r\n"*?]/.test(name) || name.split("\\").some(s=>s===".." || s===".git")) throw Error("Unsafe packaged path "+name);
  if (/(^|\\)(?:\.env(?:$|\.)|\.npmrc|app\.db|id_rsa|an?swer\.key)/i.test(name)) throw Error("Unexpected mutable data "+name);
  if (st.isDirectory()) dirs.push(name);
  else if(!files.includes(name)) files.push(name);
}
// Generate an exact file allowlist. An update or uninstall never recursively deletes an app or profile directory.
const esc = path => path.replaceAll("$","$$$$");
const remove = files.sort().map(file=>'Delete "$R9\\'+esc(file)+'"');
for(const dir of dirs.sort((a,b)=>b.length-a.length)) remove.push('RMDir "$R9\\'+esc(dir)+'"');
remove.push('RMDir "$R9"');
save(join(build,"remove-files.nsh"),"\uFEFF"+remove.join("\r\n")+"\r\n");
console.log("Staged",runtime.size,"server dependencies;",table.length,"notice records;",files.length,"allowlisted files; longest relative path",Math.max(...files.map(f=>f.length)));
