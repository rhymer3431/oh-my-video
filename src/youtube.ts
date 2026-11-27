import {join} from "node:path";
import {statSync} from "node:fs";
import {ROOT,createDir,filePath,findPython,hashFile,json,now,pathInside,run,writeJson} from "./common";

const ID=/^[A-Za-z0-9_-]{11}$/;
export const YOUTUBE_DEFAULTS={maxHeight:1080,maxDuration:3600,maxSizeMb:2048};
export type DownloadOptions={maxHeight?:number;maxDuration?:number;maxSizeMb?:number};
export type YoutubeOrigin={kind:"youtube";url:string;videoId:string;manifest:string;title:string;channel:string};

export function parseYoutubeUrl(input:string){
  let url:URL;
  try{url=new URL(input.trim());}catch{throw new Error("Invalid YouTube URL");}
  if(!["https:","http:"].includes(url.protocol)||url.username||url.password||url.port)
    throw new Error("Only ordinary YouTube HTTP(S) video URLs are supported");
  let id:string|null=null;
  const parts=url.pathname.split("/").filter(Boolean),host=url.hostname.toLowerCase();
  if(host==="youtu.be"||host==="www.youtu.be"){
    if(parts.length===1)id=parts[0];
  }else if(["youtube.com","www.youtube.com","m.youtube.com","music.youtube.com"].includes(host)){
    if(url.pathname==="/watch"&&url.searchParams.getAll("v").length===1)id=url.searchParams.get("v");
    else if(parts.length===2&&["shorts","live","embed","v"].includes(parts[0]))id=parts[1];
  }else if(["youtube-nocookie.com","www.youtube-nocookie.com"].includes(host)&&parts.length===2&&parts[0]==="embed"){
    id=parts[1];
  }
  if(!id||!ID.test(id))throw new Error("A single YouTube video ID is required (watch, shorts, youtu.be or embed; not a channel/playlist)");
  return {videoId:id,url:"https://www.youtube.com/watch?v="+id};
}
function limit(name:string,v:number,min:number,max:number){
  if(!Number.isInteger(v)||v<min||v>max)throw new Error(name+" must be an integer in "+min+".."+max);
  return v;
}
export function downloadOptions(opts:DownloadOptions={}){
  return {maxHeight:limit("max height",opts.maxHeight??YOUTUBE_DEFAULTS.maxHeight,144,2160),
    maxDuration:limit("max duration",opts.maxDuration??YOUTUBE_DEFAULTS.maxDuration,1,14400),
    maxSizeMb:limit("max size MiB",opts.maxSizeMb??YOUTUBE_DEFAULTS.maxSizeMb,1,16384)};
}
export async function downloadYoutube(root:string,input:string,opts:DownloadOptions={}){
  const u=parseYoutubeUrl(input),o=downloadOptions(opts),dir=createDir(join(root,"input"));
  const maxBytes=o.maxSizeMb*1024*1024;
  const log=join(root,"logs","download.log");
  const r=await run(findPython(),[join(ROOT,"scripts/download_youtube.py"),u.url,u.videoId,dir,
    "--max-height",String(o.maxHeight),"--max-duration",String(o.maxDuration),"--max-bytes",String(maxBytes)],{log,timeout:30*60_000});
  // yt-dlp quiet mode leaves stdout for the single sanitized JSON record.
  let d:any;
  try{d=JSON.parse(r.stdout.trim());}catch{throw new Error("Downloader returned invalid metadata; see "+log);}
  if(d.schema!=="omv.youtube-source.v1"||d.url!==u.url||d.videoId!==u.videoId||
    typeof d.file!=="string"||!/^source\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(d.file))
    throw new Error("Downloader metadata does not match requested video");
  const source=filePath(pathInside(dir,d.file)),bytes=statSync(source).size;
  if(bytes!==d.bytes||bytes<=0||bytes>maxBytes||!Number.isFinite(d.duration)||d.duration<=0||d.duration>o.maxDuration+1||
    !Number.isInteger(d.height)||d.height<=0||d.height>o.maxHeight)
    throw new Error("Downloaded media failed source validation");
  const sourceHash=await hashFile(source);
  const manifest={...d,source:"input/"+d.file,sourceHash,downloadedAt:now()};
  writeJson(join(root,"download.json"),manifest);
  const origin:YoutubeOrigin={kind:"youtube",url:u.url,videoId:u.videoId,manifest:"download.json",title:d.title,channel:d.channel};
  return {source,sourceHash,origin};
}

