import {beforeAll,afterAll,describe,expect,test} from "bun:test";
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {ROOT,findPython,hashFile,json,run} from "../src/common";
import {parseYoutubeUrl,downloadOptions} from "../src/youtube";

const id="el3E4MbxRqQ",url="https://www.youtube.com/watch?v="+id;
let temp:string,fixture:string,stub:string;
beforeAll(async()=>{
  mkdirSync(join(ROOT,"out"),{recursive:true});
  temp=mkdtempSync(join(ROOT,"out","test-youtube-"));fixture=join(temp,"fixture");
  await run(findPython(),[join(ROOT,"tests/generate_effects.py"),fixture],{timeout:30000});
  stub=join(temp,"mock-python");mkdirSync(join(stub,"yt_dlp"),{recursive:true});
  writeFileSync(join(stub,"yt_dlp","version.py"),'__version__="mock-test"\n');
  writeFileSync(join(stub,"yt_dlp","utils.py"),'class DownloadError(Exception): pass\n');
  writeFileSync(join(stub,"yt_dlp","__init__.py"),`import os,shutil
from pathlib import Path
from .utils import DownloadError
class YoutubeDL:
    def __init__(self, opts):
        self.opts=opts
        assert opts["noplaylist"] and not opts["remote_components"]
        assert "cookiefile" not in opts and "cookiesfrombrowser" not in opts
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def extract_info(self,url,download=True,ie_key=None):
        assert url=="https://www.youtube.com/watch?v=el3E4MbxRqQ"
        assert download and ie_key=="Youtube"
        mode=os.environ.get("OMV_TEST_YT_MODE","ok")
        info={"id":"el3E4MbxRqQ","title":"Mock video","channel":"Mock channel","duration":3,
              "live_status":"not_live","url":"https://signed.invalid/private-token"}
        if mode=="too-long":info["duration"]=99999
        if mode=="live":info["is_live"]=True
        if mode=="bad-id":info["id"]="AAAAAAAAAAA"
        if mode=="no-duration":info.pop("duration")
        if mode=="size-metadata":info["filesize"]=self.opts["max_filesize"]+1
        self.opts["match_filter"](info,incomplete=False)
        if mode=="network-fail":raise DownloadError("simulated network failure")
        dst=Path(self.opts["outtmpl"].replace("%(ext)s","mp4"))
        if mode=="size-progress":
            self.opts["progress_hooks"][0]({"status":"downloading","filename":str(dst),"downloaded_bytes":self.opts["max_filesize"]+1})
        elif mode=="partial":
            dst.with_suffix(".mp4.part").write_bytes(b"partial")
        elif mode=="bad-media":dst.write_bytes(b"not a video")
        else:
            shutil.copyfile(os.environ["OMV_TEST_YT_MEDIA"],dst)
            self.opts["progress_hooks"][0]({"status":"finished","filename":str(dst),"downloaded_bytes":dst.stat().st_size})
        return info
`);
},60000);
afterAll(()=>{if(temp&&temp.startsWith(join(ROOT,"out","test-youtube-")))rmSync(temp,{recursive:true,force:true});});
async function cli(args:string[],mode="ok"){
  const p=Bun.spawn([process.execPath,join(ROOT,"src/cli.ts"),...args],{
    cwd:ROOT,env:{...process.env,PYTHONPATH:stub,OMV_TEST_YT_MEDIA:join(fixture,"reference.mp4"),OMV_TEST_YT_MODE:mode},
    stdout:"pipe",stderr:"pipe"
  });
  const [stdout,stderr,exit]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
  return {stdout,stderr,exit};
}

describe("YouTube URL acquisition and analysis",()=>{
  test("URL goes directly to the unified effect graph without manual download or analysis steps",async()=>{
    const out=join(temp,"url-reconstruction");
    const r=await cli(["reconstruct","--url",url,"--out",out,"--quality","fast","--plan-only"]);
    if(r.exit!==0)throw new Error(r.stderr+"\n"+r.stdout);
    const result=JSON.parse(r.stdout),j=json(join(result.job,"job.json"));
    expect(j.sourceOrigin.videoId).toBe(id);expect(result.status).toBe("planned");
    expect(json(result.graph).schema).toBe("omv.effect-graph.v2");
    const state=json(join(out,"workflow.json"));
    expect(state.stages.input.status).toBe("complete");expect(state.stages.graph.status).toBe("complete");
    const again=await cli(["reconstruct","--out",out,"--resume"],"network-fail");
    expect(again.exit).toBe(0);expect(JSON.parse(again.stdout).graph).toBe(result.graph);
  },60000);
  test("normalizes only single-video YouTube URL variants",()=>{
    for(const s of [url+"&list=PL123&t=8s","https://youtu.be/"+id+"?si=tracking","https://m.youtube.com/shorts/"+id,"https://youtube.com/live/"+id,"https://www.youtube-nocookie.com/embed/"+id]){
      expect(parseYoutubeUrl(s)).toEqual({videoId:id,url});
    }
  });
  test("rejects playlist, channel, foreign host, credentials and ambiguous IDs",()=>{
    for(const s of ["https://www.youtube.com/playlist?list=PL123","https://youtube.com/@channel","https://youtube.com.evil.test/watch?v="+id,
      "https://user:pass@youtube.com/watch?v="+id,"http://localhost/watch?v="+id,"https://youtu.be/"+id+"/extra",
      url+"&v=AAAAAAAAAAA","file:///tmp/source.mp4","https://youtube.com:444/watch?v="+id,"https://youtu.be/short"]){
      expect(()=>parseYoutubeUrl(s)).toThrow();
    }
    expect(()=>downloadOptions({maxHeight:2161})).toThrow();
    expect(()=>downloadOptions({maxSizeMb:0})).toThrow();
  });
  test("mocked downloader plus actual local rea-video and effects complete in one CLI",async()=>{
    const out=join(temp,"url-job");
    const r=await cli(["analyze","--url","https://youtu.be/"+id+"?list=PL123","--out",out,"--effects","--max-duration","30","--max-size-mb","20"]);
    if(r.exit!==0)throw new Error(r.stderr+"\n"+r.stdout);
    const j=json(join(out,"job.json")),d=json(join(out,"download.json")),result=JSON.parse(r.stdout);
    expect(j.phase).toBe("analyzed");expect(j.sourceOrigin.videoId).toBe(id);
    expect(j.source).toBe(join(out,"input","source.mp4"));expect(j.sourceHash).toBe(await hashFile(j.source));expect(d.sourceHash).toBe(j.sourceHash);
    expect(d.url).toBe(url);expect(d.duration).toBeCloseTo(3);expect(d.ytDlpVersion).toBe("mock-test");
    expect(JSON.stringify(d)).not.toContain("private-token");expect(existsSync(join(out,"analysis","breakdown.json"))).toBe(true);
    expect(existsSync(join(out,"effects","effects.json"))).toBe(true);expect(result.effects.failed).toEqual([]);
    const again=await cli(["analyze","--url",url,"--out",out]);expect(again.exit).toBe(1);expect(again.stderr).toContain("Refusing existing output");
    expect(await hashFile(j.source)).toBe(j.sourceHash);
  },60000);
  test("--video URL alias and status include source provenance",async()=>{
    const out=join(temp,"alias");const r=await cli(["analyze","--video",url,"--out",out]);
    if(r.exit!==0)throw new Error(r.stderr);
    const s=await cli(["status","--job",out]);expect(JSON.parse(s.stdout).sourceOrigin.url).toBe(url);
  },60000);
  test("invalid options and URL fail before any output creation",async()=>{
    for(const args of [
      ["--url","https://not-youtube.test/video"],
      ["--url",url,"--video",join(fixture,"reference.mp4")],
      ["--url",url,"--max-height","99999"],
      ["--video",join(fixture,"reference.mp4"),"--max-duration","30"],
      ["--url",url,"--vlm"]
    ]){
      const out=join(temp,"invalid-"+args.length+"-"+args[0].slice(2));
      const r=await cli(["analyze",...args,"--out",out]);expect(r.exit).toBe(1);expect(existsSync(out)).toBe(false);
    }
  },30000);
  test("download rejection and incomplete media never reach rea-video",async()=>{
    for(const mode of ["too-long","live","bad-id","no-duration","size-metadata","size-progress","partial","bad-media","network-fail"]){
      const out=join(temp,"failure-"+mode);
      const r=await cli(["analyze","--url",url,"--out",out,"--max-duration","30","--max-size-mb","2"],mode);
      expect(r.exit).toBe(1);expect(json(join(out,"failure.json")).phase).toBe("download");
      expect(existsSync(join(out,"job.json"))).toBe(false);expect(existsSync(join(out,"analysis"))).toBe(false);
      expect(existsSync(join(out,"logs","download.log"))).toBe(true);
    }
    const s=await cli(["status","--job",join(temp,"failure-network-fail")]);
    expect(JSON.parse(s.stdout).status).toBe("failed");
  },60000);
});

