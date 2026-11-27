"""OMV v0.3: conservative static-background separation and reusable glow-field inference.

All measurements are on bounded nominal-CFR samples. A static plate and opaque-sprite
hypothesis are only exported after coverage and held-out appearance checks. The
particle recipe contains statistics, never source frames or exact particle paths.
"""
import argparse,json,math,subprocess
from pathlib import Path
import cv2
import numpy as np
from effects import sample, rounded, hex_color
from vision import ssim

cv2.setNumThreads(2)


def median_plate(frames):
    # Limit memory by computing the temporal median in horizontal tiles.
    n=len(frames); h,w=frames[0].shape[:2]
    plate=np.empty_like(frames[0])
    support=np.zeros((h,w),np.float32)
    for y in range(0,h,48):
        stack=np.stack([f[y:y+48] for f in frames])
        m=np.median(stack,axis=0).astype(np.uint8)
        plate[y:y+48]=m
        support[y:y+48]=np.mean(np.max(np.abs(stack.astype(np.int16)-m.astype(np.int16)),axis=3)<=15,axis=0)
    return plate,support


def residual(frame,plate):
    return np.max(np.abs(frame.astype(np.int16)-plate.astype(np.int16)),axis=2)


def foreground(frame,plate):
    d=residual(frame,plate)
    mask=(d>=23).astype(np.uint8)
    mask=cv2.morphologyEx(mask,cv2.MORPH_OPEN,np.ones((3,3),np.uint8))
    mask=cv2.morphologyEx(mask,cv2.MORPH_CLOSE,np.ones((5,5),np.uint8))
    n,lab,stats,centers=cv2.connectedComponentsWithStats(mask,8)
    h,w=mask.shape; ds=[]
    for i,(x,y,rw,rh,area) in enumerate(stats[1:],1):
        if area<max(40,h*w*.001) or area>h*w*.36 or min(rw,rh)<9:continue
        if x<2 or y<2 or x+rw>w-2 or y+rh>h-2:continue
        local=(lab[y:y+rh,x:x+rw]==i).astype(np.uint8)
        # Fill interior holes caused by similar colors, but do not fill concavities.
        cs,_=cv2.findContours(local,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(local,cs,-1,1,cv2.FILLED)
        crop=frame[y:y+rh,x:x+rw].copy()
        pix=crop[local>0]
        hist=cv2.calcHist([crop],[0,1,2],local,[4,4,4],[0,256]*3).ravel()
        hist=hist/max(1,hist.sum())
        ds.append({"box":[int(x),int(y),int(rw),int(rh)],"center":np.array([x+rw/2,y+rh/2]),
                   "area":int(local.sum()),"mask":local,"crop":crop,"hist":hist})
    ds.sort(key=lambda d:d["area"],reverse=True)
    return ds[:32],mask


def track_objects(detections,times,w,h):
    tracks=[];active=[]
    for idx,ds in enumerate(detections):
        candidates=[]
        for k in active:
            tr=tracks[k]; p=tr[-1]
            if p["i"]!=idx-1:continue
            dt=times[idx]-p["t"]; pred=p["center"].copy()
            if len(tr)>1:
                q=tr[-2]
                pred+=(p["center"]-q["center"])*dt/max(.0001,p["t"]-q["t"])
            for j,d in enumerate(ds):
                distance=np.linalg.norm(d["center"]-pred)/max(w,h)
                ratio=max(d["area"]/p["area"],p["area"]/d["area"])
                color=.5*np.abs(d["hist"]-p["hist"]).sum()
                if distance>max(.025,dt*.65) or ratio>1.8 or color>.38:continue
                candidates.append((distance+.10*color+.035*math.log(ratio),k,j))
        candidates.sort();used_k=set();used_j=set();next_active=[]
        for cost,k,j in candidates:
            if k in used_k or j in used_j:continue
            if any(kk==k and jj!=j and jj not in used_j and cc<cost+.008 for cc,kk,jj in candidates):continue
            tracks[k].append({**ds[j],"i":idx,"t":times[idx]});used_k.add(k);used_j.add(j);next_active.append(k)
        for j,d in enumerate(ds):
            if j not in used_j and len(tracks)<256:
                tracks.append([{**d,"i":idx,"t":times[idx]}]);next_active.append(len(tracks)-1)
        active=next_active
    return tracks


def sprite_match(track,frames,plate):
    # The representative is from an even sample; evaluate normalized shape/texture on odd samples.
    train=[p for p in track if p["i"]%2==0]
    hold=[p for p in track if p["i"]%2==1]
    if len(train)<3 or len(hold)<3:return None
    def quality(p):
        return p["area"]*(1+.001*cv2.Laplacian(cv2.cvtColor(p["crop"],cv2.COLOR_BGR2GRAY),cv2.CV_32F).var())
    anchor=max(train,key=quality)
    x,y,w,h=anchor["box"]
    alpha=anchor["mask"].astype(np.float32)
    rgba=np.dstack([anchor["crop"],np.rint(alpha*255).astype(np.uint8)])
    ious=[];errors=[]
    for p in hold:
        x1,y1,w1,h1=p["box"]
        a=cv2.resize(alpha,(w1,h1),interpolation=cv2.INTER_LINEAR)
        fg=cv2.resize(anchor["crop"],(w1,h1),interpolation=cv2.INTER_LINEAR)
        m=p["mask"]>0;pred=a>=.5;union=m|pred
        ious.append(float((m&pred).sum()/max(1,union.sum())))
        bg=plate[y1:y1+h1,x1:x1+w1]
        recon=fg.astype(np.float32)*a[:,:,None]+bg.astype(np.float32)*(1-a[:,:,None])
        errors.append(float(np.abs(recon-p["crop"])[union].mean()/255))
    return {"anchor":anchor,"rgba":rgba,"holdout_mask_iou":rounded(np.mean(ious)),
            "holdout_mae":rounded(np.mean(errors)),"holdout_samples":len(hold)}


def analyze_layers(frames,times,sampling,out,extract):
    h,w=frames[0].shape[:2]
    plate,support=median_plate(frames)
    ds=[];masks=[]
    for f in frames:
        d,m=foreground(f,plate);ds.append(d);masks.append(m)
    stable=float(np.mean(support>=.60))
    change=float(np.median([m.mean() for m in masks]))
    # Static pixels and persistent local change are required. No camera compensation here.
    status="candidate" if len(frames)>=8 and stable>=.78 and change<=.28 else "unsupported-static-plate"
    report={"status":status,"width":w,"height":h,"sampling":sampling,"static_pixel_support":rounded(stable),
            "median_foreground_fraction":rounded(change),"tracks":[],"rejected_tracks":0,
            "limitations":["Static background only; unknown/persistently occluded pixels can contaminate the median plate.",
                           "Opaque sprite hypothesis; binary mask, no true alpha recovery or occlusion/depth reconstruction.",
                           "Position and axis-aligned size only; changing shape, rotation and overlap may fail appearance gate.",
                           "Assets, when explicitly requested, contain source appearance and are not generated replacements."]}
    if status!="candidate":return report
    tracks=track_objects(ds,times,w,h)
    accounted=0
    total=sum(int(m.sum()) for m in masks)
    selected=[]
    for tr in sorted(tracks,key=lambda t:sum(p["area"] for p in t),reverse=True):
        if len(tr)<max(8,math.ceil(len(frames)*.55)):
            report["rejected_tracks"]+=1;continue
        motion=max(np.linalg.norm(p["center"]-tr[0]["center"]) for p in tr)
        if motion<max(5,max(w,h)*.018):
            report["rejected_tracks"]+=1;continue
        fit=sprite_match(tr,frames,plate)
        if fit is None or fit["holdout_mask_iou"]<.78 or fit["holdout_mae"]>.115:
            report["rejected_tracks"]+=1;continue
        if len(selected)>=12:break
        name=f"sprite_{len(selected)+1:02d}"
        # Distinct tracks must be spatially separable when simultaneously visible.
        common=False
        for prev in selected:
            lookup={p["i"]:p for p in prev["track"]}
            for p in tr:
                q=lookup.get(p["i"])
                if q is None:continue
                x,y,rw,rh=p["box"];a,b,c,d=q["box"]
                inter=max(0,min(x+rw,a+c)-max(x,a))*max(0,min(y+rh,b+d)-max(y,b))
                if inter>0.05*min(rw*rh,c*d):common=True;break
            if common:break
        if common:report["rejected_tracks"]+=1;continue
        a=fit["anchor"];x,y,rw,rh=a["box"]
        samples=[{"i":p["i"],"t":p["t"],"x":rounded(p["center"][0]/w),"y":rounded(p["center"][1]/h),
                  "w":rounded(p["box"][2]/w),"h":rounded(p["box"][3]/h)} for p in tr]
        row={"id":name,"anchor_t":a["t"],"anchor_box":[x,y,rw,rh],
             "holdout_mask_iou":fit["holdout_mask_iou"],"holdout_mae":fit["holdout_mae"],
             "holdout_samples":fit["holdout_samples"],"coverage":rounded(len(tr)/len(frames)),
             "samples":samples,"asset":name+".png" if extract else None}
        selected.append({"row":row,"track":tr,"rgba":fit["rgba"]})
        accounted+=sum(int(masks[p["i"]][p["box"][1]:p["box"][1]+p["box"][3],p["box"][0]:p["box"][0]+p["box"][2]][p["mask"]>0].sum()) for p in tr)
    report["foreground_explained_fraction"]=rounded(min(1,accounted/max(1,total)))
    report["tracks"]=[x["row"] for x in selected]
    # Background-only on zero activity is not a successful separated reconstruction.
    report["status"]="separated-candidate" if selected and report["foreground_explained_fraction"]>=.72 else "incomplete"
    if extract and report["status"]=="separated-candidate":
        if not cv2.imwrite(str(out/"plate.png"),plate):raise RuntimeError("Cannot save plate")
        report["plate_asset"]="plate.png"
        for p in selected:
            if not cv2.imwrite(str(out/p["row"]["asset"]),p["rgba"]):raise RuntimeError("Cannot save sprite")
    else:
        report["plate_asset"]=None
        for r in report["tracks"]:r["asset"]=None
    return report


def dark_plate(frames):
    h,w=frames[0].shape[:2]; plate=np.empty_like(frames[0])
    for y in range(0,h,48):
        st=np.stack([f[y:y+48] for f in frames])
        plate[y:y+48]=np.percentile(st,20,axis=0).astype(np.uint8)
    return plate


def glow_peaks(frame,plate):
    delta=np.maximum(frame.astype(np.float32)-plate.astype(np.float32),0)
    signal=delta.max(axis=2)
    blurred=cv2.GaussianBlur(signal,(3,3),.6)
    # Difference-of-Gaussians discourages broad illumination changes.
    dog=blurred-cv2.GaussianBlur(blurred,(0,0),5)
    mask=(dog>=10)&(blurred>=24)&(blurred>=cv2.dilate(blurred,np.ones((5,5),np.uint8))-1e-4)
    ys,xs=np.where(mask)
    h,w=signal.shape; out=[]
    order=np.argsort(blurred[ys,xs])[::-1][:350]
    for k in order:
        x,y=int(xs[k]),int(ys[k])
        if x<7 or y<7 or x>=w-7 or y>=h-7:continue
        if any((x-p["x"])**2+(y-p["y"])**2<9 for p in out):continue
        patch=signal[y-6:y+7,x-6:x+7]
        yy,xx=np.mgrid[-6:7,-6:7]; r2=xx*xx+yy*yy
        floor=float(np.median(patch[r2>=29]));amp=float(patch[6,6]-floor)
        if amp<24 or floor>amp*.6:continue
        v=np.maximum(patch-floor,0)
        # Fit a radial Gaussian via a log-linear regression over its core.
        valid=(r2>0)&(r2<=25)&(v>amp*.13)&(v<amp*.93)
        if valid.sum()<8:continue
        r=r2[valid].astype(float); ylog=np.log(np.maximum(v[valid]/amp,.001))
        slope=float((r@ylog)/(r@r))
        if slope>=-.007:continue
        sigma=math.sqrt(-.5/slope)
        if not .75<=sigma<=5.5:continue
        rmse=float(np.sqrt(np.mean((v[np.sqrt(r2)<=5]-amp*np.exp(slope*r2[np.sqrt(r2)<=5]))**2))/amp)
        if rmse>.27:continue
        rgb=np.maximum(delta[y,x]-floor,0)[::-1]
        if rgb.max()<20:continue
        def subpixel(left,center,right):
            z=np.log(np.maximum([left,center,right],1.))
            den=z[0]-2*z[1]+z[2]
            return float(np.clip(.5*(z[0]-z[2])/den,-.7,.7)) if den<-.001 else 0.
        dx=subpixel(v[6,5],v[6,6],v[6,7]);dy=subpixel(v[5,6],v[6,6],v[7,6])
        out.append({"x":x+dx,"y":y+dy,"sigma":sigma,"amplitude":amp,"rgb":(rgb/max(1,rgb.max())).tolist(),"rmse":rmse})
    bright=signal>24
    explained=np.zeros_like(bright,dtype=np.uint8)
    for p in out:
        rad=max(1,math.ceil(1.15*p["sigma"]*math.sqrt(max(0,2*math.log(max(1,p["amplitude"]/24))))))
        cv2.circle(explained,(round(p["x"]),round(p["y"])),rad,1,-1)
    return out,float(np.mean(bright)),float(np.sum(bright&(explained>0))/max(1,bright.sum()))


def glow_metrics(frames,times):
    h,w=frames[0].shape[:2];plate=dark_plate(frames)
    detections=[];coverage=[];explained=[]
    for f in frames:
        d,c,e=glow_peaks(f,plate);detections.append(d);coverage.append(c);explained.append(e)
    points=[p for row in detections for p in row]
    counts=np.array([len(row) for row in detections])
    grid=np.ones((4,6),np.float64)*.001
    for p in points:grid[min(3,int(p["y"]*4/h)),min(5,int(p["x"]*6/w))]+=1
    grid/=grid.sum()
    # Mutual nearest neighbors, reject ambiguous close matches; not recovered trajectories.
    velocities=[]
    lag=max(1,min(5,round(.16/max(.001,float(np.median(np.diff(times))))))) if len(times)>1 else 1
    for a,b,t0,t1 in zip(detections,detections[lag:],times,times[lag:]):
        if not a or not b:continue
        dt=t1-t0
        aa=np.array([[p["x"],p["y"]] for p in a]);bb=np.array([[p["x"],p["y"]] for p in b])
        dist=np.linalg.norm(aa[:,None,:]-bb[None,:,:],axis=2)
        for i,j in enumerate(dist.argmin(axis=1)):
            if dist[:,j].argmin()!=i or dist[i,j]>max(2,max(w,h)*dt*.25):continue
            if abs(a[i]["sigma"]-b[j]["sigma"])>max(.6,a[i]["sigma"]*.35):continue
            if len(b)>1 and np.partition(dist[i],1)[1]<dist[i,j]+1.2:continue
            velocities.append((bb[j]-aa[i])/dt/[w,h])
    # Reject bright, extensively changing background. Dark stationary low-percentile plate is only a candidate.
    bg_luma=float(cv2.cvtColor(plate,cv2.COLOR_BGR2GRAY).mean()/255)
    median_count=float(np.median(counts))
    fraction=float(np.median(coverage))
    explained_fraction=float(np.median(explained))
    status="glow-field-candidate" if len(frames)>=8 and median_count>=8 and len(points)>=80 and bg_luma<=.32 and .001<=fraction<=.38 and len(velocities)>=20 and explained_fraction>=.40 else "unsupported-glow-field"
    metrics={"status":status,"sample_count":len(frames),"analysis_size":[w,h],"median_detected_count":rounded(median_count),
             "count_quantiles":[rounded(x) for x in np.quantile(counts,[.1,.5,.9])],"bright_fraction":rounded(fraction),
             "background_luma":rounded(bg_luma),"peak_explained_bright_fraction":rounded(explained_fraction),"velocity_pairs":len(velocities),"velocity_lag_samples":lag,"density_grid":grid.tolist(),
             "background_color":hex_color(np.median(plate.reshape(-1,3),axis=0))}
    if points:
        metrics.update({"sigma_quantiles_normalized":[rounded(x/max(w,h)) for x in np.quantile([p["sigma"] for p in points],[.1,.5,.9])],
                        "amplitude_quantiles":[rounded(x/255) for x in np.quantile([p["amplitude"] for p in points],[.1,.5,.9])],
                        "rgb_ratio":np.median([p["rgb"] for p in points],axis=0).tolist(),
                        "median_radial_fit_rmse":rounded(np.median([p["rmse"] for p in points]))})
    if velocities:
        v=np.array(velocities)
        metrics["drift_canvas_per_s"]=[rounded(x) for x in np.median(v,axis=0)]
        metrics["velocity_mad_canvas_per_s"]=[rounded(x) for x in np.median(np.abs(v-np.median(v,axis=0)),axis=0)]
    return metrics


def make_recipe(m,seed=73):
    if m["status"]!="glow-field-candidate":return None
    return {"schema":"omv.glow-recipe.v1","seed":seed,"count":int(np.clip(round(m["median_detected_count"]*1.18),8,350)),
            "count_basis":"detected visible peaks with modest overlap correction; not emitter count",
            "sigma_quantiles_normalized":m["sigma_quantiles_normalized"],"amplitude_quantiles":m["amplitude_quantiles"],
            "rgb_ratio":m["rgb_ratio"],"density_grid":m["density_grid"],
            "drift_canvas_per_s":m["drift_canvas_per_s"],"velocity_mad_canvas_per_s":m["velocity_mad_canvas_per_s"],
            "lifetime_s":None,"boundary":"wrap","background_color":m["background_color"],
            "limitations":["Stochastic style approximation; seed, emitter, lifetime and original trajectories are not recovered.",
                           "Normal-alpha glow over dark content approximates additive/screen; no exact blend mode inferred.",
                           "No smoke volume, turbulent flow, motion blur or dense occlusion reconstruction."]}


def validate_recipe(r):
    if r.get("schema")!="omv.glow-recipe.v1":raise ValueError("Invalid recipe schema")
    if not isinstance(r.get("count"),int) or not 1<=r["count"]<=350:raise ValueError("Invalid count")
    if not isinstance(r.get("seed"),int) or not 0<=r["seed"]<=2**32-1:raise ValueError("Invalid seed")
    for k,n,lo,hi in [("sigma_quantiles_normalized",3,.0005,.03),("amplitude_quantiles",3,.01,1.2),("rgb_ratio",3,0,1),("drift_canvas_per_s",2,-1,1),("velocity_mad_canvas_per_s",2,0,1)]:
        arr=r.get(k)
        if not isinstance(arr,list) or len(arr)!=n or not all(isinstance(x,(float,int)) and math.isfinite(x) and lo<=x<=hi for x in arr):raise ValueError("Invalid "+k)
    grid=np.array(r.get("density_grid"),float)
    if grid.shape!=(4,6) or not np.isfinite(grid).all() or grid.min()<0 or grid.sum()<=0:raise ValueError("Invalid density grid")
    if not isinstance(r.get("background_color"),str) or len(r["background_color"])!=7 or r["background_color"][0]!="#":raise ValueError("Invalid background")
    bytes.fromhex(r["background_color"][1:])
    if r.get("boundary")!="wrap":raise ValueError("Unsupported boundary")
    return r


def render_glow(r,w,h,fps,duration,out):
    validate_recipe(r)
    if not 64<=w<=1920 or not 64<=h<=1080 or w%2 or h%2 or not 1<=fps<=60 or not 0<duration<=30:raise ValueError("Render outside bounded supported range")
    rng=np.random.default_rng(r["seed"]); n=r["count"]
    grid=np.array(r["density_grid"],float).ravel();grid/=grid.sum()
    cells=rng.choice(24,n,p=grid)
    pos=np.column_stack([(cells%6+rng.random(n))/6,(cells//6+rng.random(n))/4])
    sig=np.interp(rng.random(n),[0,.5,1],r["sigma_quantiles_normalized"])*max(w,h)
    amp=np.interp(rng.random(n),[0,.5,1],r["amplitude_quantiles"])*255
    drift=np.array(r["drift_canvas_per_s"]);mad=np.array(r["velocity_mad_canvas_per_s"])
    vel=np.clip(drift+rng.normal(0,1,(n,2))*mad*1.4826,-.5,.5)
    rgb=np.array(r["rgb_ratio"][::-1],np.float32);rgb/=max(.001,rgb.max())
    count=max(1,round(fps*duration))
    # Alpha video is procedurally generated. No input frames are read here.
    args=["ffmpeg","-nostdin","-v","error","-f","rawvideo","-pix_fmt","bgra","-s",f"{w}x{h}","-r",str(fps),"-i","-","-an","-c:v","prores_ks","-profile:v","4","-pix_fmt","yuva444p10le",str(out/"glow.mov")]
    preview=["ffmpeg","-nostdin","-v","error","-f","rawvideo","-pix_fmt","bgr24","-s",f"{w}x{h}","-r",str(fps),"-i","-","-an","-c:v","libx264","-crf","14","-pix_fmt","yuv420p",str(out/"preview.mp4")]
    a=subprocess.Popen(args,stdin=subprocess.PIPE);b=subprocess.Popen(preview,stdin=subprocess.PIPE)
    bg=np.array([int(r["background_color"][i:i+2],16) for i in (5,3,1)],np.float32)
    try:
        for frame in range(count):
            t=frame/fps
            field=np.zeros((h,w),np.float32)
            xy=(pos+vel*t)%1
            for p,s,v in zip(xy,sig,amp):
                x,y=p*[w,h];rad=max(2,math.ceil(s*3.5))
                x0,y0=max(0,math.floor(x-rad)),max(0,math.floor(y-rad))
                x1,y1=min(w,math.ceil(x+rad+1)),min(h,math.ceil(y+rad+1))
                yy,xx=np.mgrid[y0:y1,x0:x1]
                field[y0:y1,x0:x1]+=v*np.exp(-((xx-x)**2+(yy-y)**2)/(2*s*s))
            alpha=np.clip(field/255,0,1)
            arr=np.empty((h,w,4),np.uint8);arr[:,:,:3]=np.rint(rgb*255).astype(np.uint8);arr[:,:,3]=np.rint(alpha*255).astype(np.uint8)
            combined=np.rint(bg[None,None,:]*(1-alpha[:,:,None])+rgb[None,None,:]*255*alpha[:,:,None]).clip(0,255).astype(np.uint8)
            a.stdin.write(arr.tobytes());b.stdin.write(combined.tobytes())
    finally:
        a.stdin.close();b.stdin.close()
        ra,rb=a.wait(),b.wait()
    if ra or rb:raise RuntimeError("Glow encoder failed")
    return {"frames":count,"fps":fps,"size":[w,h],"alpha_media":"glow.mov","preview":"preview.mp4"}

def layer_qa(reference,candidate,plate_path,start,end):
    from effect_qa import read
    plate=cv2.imread(str(plate_path))
    if plate is None:raise ValueError("Invalid QA plate")
    h,w=plate.shape[:2];a,b=cv2.VideoCapture(reference),cv2.VideoCapture(candidate)
    if not a.isOpened() or not b.isOpened():raise ValueError("Unreadable candidate/reference")
    fps=float(a.get(cv2.CAP_PROP_FPS));count=float(a.get(cv2.CAP_PROP_FRAME_COUNT))
    lo=max(0,math.ceil(start*fps-.002));hi=min(int(count)-1,math.ceil(end*fps-.002)-1)
    ids=np.unique(np.rint(np.linspace(lo,hi,min(180,max(1,hi-lo+1)))).astype(int))
    rows=[]
    try:
        for idx in ids:
            t=idx/fps
            r=read(a,t,(h,w));c=read(b,max(0,t-start),(h,w))
            if r is None or c is None:continue
            rm=residual(r,plate)>23;cm=residual(c,plate)>23
            if not (rm|cm).any():continue
            rows.append({"t":rounded(t),"iou":float((rm&cm).sum()/max(1,(rm|cm).sum())),
                         "mae":float(np.abs(r.astype(np.float32)-c.astype(np.float32)).mean()/255),
                         "ssim":ssim(cv2.cvtColor(r,cv2.COLOR_BGR2GRAY),cv2.cvtColor(c,cv2.COLOR_BGR2GRAY))})
        dur=float(b.get(cv2.CAP_PROP_FRAME_COUNT)/max(.001,b.get(cv2.CAP_PROP_FPS)))
    finally:a.release();b.release()
    return {"status":"measured" if rows else "unsupported","samples":len(rows),"sample_coverage":len(rows)/max(1,len(ids)),
            "duration_error_s":abs(dur-(end-start)),**{k:float(np.mean([r[k] for r in rows])) if rows else None for k in ["iou","mae","ssim"]},
            "note":"Foreground against estimated static plate, nominal CFR sampling. Not independent segmentation truth.",
            "frames":rows}


def main():
    p=argparse.ArgumentParser();sp=p.add_subparsers(dest="cmd",required=True)
    for mode in ("layers","particles"):
        a=sp.add_parser(mode);a.add_argument("video");a.add_argument("start",type=float);a.add_argument("end",type=float);a.add_argument("out",type=Path)
        a.add_argument("--rate",type=float,default=24);a.add_argument("--max-samples",type=int,default=120);a.add_argument("--extract-assets",action="store_true")
    a=sp.add_parser("render");a.add_argument("recipe",type=Path);a.add_argument("out",type=Path);a.add_argument("--width",type=int,required=True);a.add_argument("--height",type=int,required=True);a.add_argument("--fps",type=int,required=True);a.add_argument("--duration",type=float,required=True)
    a=sp.add_parser("particle-qa");a.add_argument("reference");a.add_argument("candidate");a.add_argument("start",type=float);a.add_argument("end",type=float);a.add_argument("out",type=Path)
    a=sp.add_parser("layer-qa");a.add_argument("reference");a.add_argument("candidate");a.add_argument("plate",type=Path);a.add_argument("start",type=float);a.add_argument("end",type=float);a.add_argument("out",type=Path)
    args=p.parse_args()
    if args.cmd=="layer-qa":
        args.out.write_text(json.dumps(layer_qa(args.reference,args.candidate,args.plate,args.start,args.end),indent=2));return
    if args.cmd=="render":
        r=json.loads(args.recipe.read_text());data=render_glow(r,args.width,args.height,args.fps,args.duration,args.out)
        (args.out/"render.json").write_text(json.dumps(data,indent=2));return
    if args.cmd=="particle-qa":
        a,t,_=sample(args.reference,args.start,args.end,24,120);b,u,_=sample(args.candidate,0,args.end-args.start,24,120)
        x,y=glow_metrics(a,t),glow_metrics(b,u)
        cap=cv2.VideoCapture(args.candidate);duration=float(cap.get(cv2.CAP_PROP_FRAME_COUNT)/max(.001,cap.get(cv2.CAP_PROP_FPS)));cap.release()
        result={"reference":x,"candidate":y,"status":"unsupported","duration_error_s":abs(duration-(args.end-args.start))}
        if x["status"]==y["status"]=="glow-field-candidate":
            rel=lambda key:abs(y[key]-x[key])/max(.00001,x[key])
            quant=lambda key:abs(y[key][1]-x[key][1])/max(.00001,x[key][1])
            result.update({"status":"measured","relative_count_error":rounded(rel("median_detected_count")),
                           "relative_sigma_error":rounded(quant("sigma_quantiles_normalized")),
                           "relative_amplitude_error":rounded(quant("amplitude_quantiles")),
                           "density_l1":rounded(np.abs(np.array(x["density_grid"])-np.array(y["density_grid"])).sum()),
                           "drift_l2_canvas_per_s":rounded(np.linalg.norm(np.array(x["drift_canvas_per_s"])-np.array(y["drift_canvas_per_s"])))})
        args.out.write_text(json.dumps(result,indent=2));return
    if not 2<=args.rate<=60 or not 8<=args.max_samples<=180:raise ValueError("Invalid sampling")
    frames,times,sampling=sample(args.video,args.start,args.end,args.rate,args.max_samples)
    if args.cmd=="layers":data=analyze_layers(frames,times,sampling,args.out,args.extract_assets)
    else:
        data=glow_metrics(frames,times);recipe=make_recipe(data);data["recipe"]=recipe
        if recipe:(args.out/"recipe.json").write_text(json.dumps(recipe,indent=2))
    (args.out/"analysis.json").write_text(json.dumps(data,indent=2))


if __name__=="__main__":main()

