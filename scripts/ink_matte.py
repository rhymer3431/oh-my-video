"""Dark ink/reveal matte candidates and procedural alpha reconstruction.

Estimates a change mask relative to a bright endpoint, not true compositing alpha.
Never copies reference pixels into the generated matte or preview.
"""
import argparse,json,math,subprocess
from pathlib import Path
import cv2
import numpy as np
from effects import sample,rounded
cv2.setNumThreads(2)

def smooth(x,k):
    return cv2.GaussianBlur(x.astype(np.float32),(k,k),0)

def metrics(m):
    m=(m>.5).astype(np.uint8)
    n,_,stats,_=cv2.connectedComponentsWithStats(m,8)
    cs,_=cv2.findContours(m,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_NONE)
    h,w=m.shape
    length=sum(cv2.arcLength(c,True) for c in cs)
    return {"fraction":rounded(m.mean()),"components":int(sum(s[4]>=max(8,h*w*.0002) for s in stats[1:])),
            "perimeter_per_diagonal":rounded(length/math.hypot(w,h))}

def analyze(frames,times):
    h,w=frames[0].shape[:2]
    grays=np.array([cv2.cvtColor(f,cv2.COLOR_BGR2GRAY) for f in frames],np.float32)
    n=len(grays)
    if n<8:return {"status":"unsupported-dark-matte","reason":"Insufficient frames"}
    edge=max(2,min(8,n//8))
    first=np.median(grays[:edge],axis=0);last=np.median(grays[-edge:],axis=0)
    darken=float((first-last).mean())>=0
    g=grays if darken else grays[::-1]
    bright=first if darken else last;dark=last if darken else first
    # Bright stable pixels only. Limit color/content ambiguity by requiring persistent
    # relative darkening. Pixels permanently dark or changing texture are unknown.
    stable=np.median(np.abs(g[:edge]-bright),axis=0)<14
    eligible=(bright>=38)&stable
    final_ratio=np.clip((bright-dark)/np.maximum(bright,1),0,1)
    affected=eligible&(final_ratio>.38)
    affected=cv2.morphologyEx(affected.astype(np.uint8),cv2.MORPH_OPEN,np.ones((3,3),np.uint8))>0
    ratios=[]
    for f in g:
        r=np.clip((bright-f)/np.maximum(bright,1),0,1)
        r=smooth(r,3);r[~affected]=0
        ratios.append(r)
    ratios=np.array(ratios)
    binary=ratios>=.5
    cov=binary.reshape(n,-1).mean(axis=1)
    end=float(np.median(cov[-edge:]));start=float(np.median(cov[:edge]))
    # Require spatial variation beyond a single uniform fade, and mostly persistent change.
    medidx=np.argmin(np.abs(cov-(start+end)*.5))
    intermediate=ratios[medidx][affected]
    spatial_std=float(np.std(intermediate)) if len(intermediate) else 0
    monotonicity=float(np.corrcoef(np.arange(n),cov)[0,1]) if np.std(cov)>1e-6 else 0
    # Fraction of affected pixels crossing the midpoint and staying dark in the last window.
    visible=(binary[-edge:].mean(axis=0)>=.6)&affected
    ever=(binary.sum(axis=0)>0)
    persistent=float(visible.sum()/max(1,(ever&affected).sum()))
    coverage_change=end-start
    result={"status":"dark-matte-candidate" if coverage_change>=.08 and monotonicity>=.55 and spatial_std>=.14 and persistent>=.65 else "unsupported-dark-matte",
            "direction":"cover" if darken else "reveal","eligible_fraction":rounded(eligible.mean()),
            "endpoint_affected_fraction":rounded(affected.mean()),"coverage_change":rounded(coverage_change),
            "coverage_time_correlation":rounded(monotonicity),"midpoint_spatial_std":rounded(spatial_std),
            "persistent_darkening_fraction":rounded(persistent),"size":[w,h],"samples":n,
            "limitations":["Relative luminance darkening on a bright endpoint, not true source alpha.",
                           "Foreground, exposure and camera changes may confound the matte; no semantic layer or exact ink simulation recovered."]}
    if result["status"]!="dark-matte-candidate":return result
    # First sustained crossing time. Use noncrossing pixels as late-arrival region.
    arrival=np.full((h,w),1.3,np.float32)
    for i in range(n-1):
        crossing=binary[i]&binary[i+1]&(arrival>1.1)
        arrival[crossing]=i/max(1,n-1)
    arrival[~visible]=1.3
    grid=cv2.resize(arrival,(8,5),interpolation=cv2.INTER_AREA)
    # Characterize changing boundary; softness is a hypothesis derived from
    # intermediate relative darkening, not original blur radius.
    stats=[metrics(m) for m in binary]
    active=[i for i,v in enumerate(cov) if start+.20*coverage_change<=v<=start+.80*coverage_change]
    if not active:active=[int(medidx)]
    perimeter=float(np.median([stats[i]["perimeter_per_diagonal"] for i in active]))
    softness=[]
    for i in active:
        uncertain=((ratios[i]>.18)&(ratios[i]<.82)).sum()
        length=stats[i]["perimeter_per_diagonal"]*math.hypot(w,h)
        softness.append(uncertain/max(1,length)/max(w,h))
    # Fit in normalized increasing time; original order retained in output curve.
    original=cov if darken else cov[::-1]
    ts=np.array(times);u=(ts-ts[0])/max(.001,ts[-1]-ts[0])
    curve=[[rounded(t),rounded(v)] for t,v in zip(u,original)]
    result.update({"coverage_curve":curve,"arrival_grid":grid.tolist(),
                   "median_boundary_perimeter":rounded(perimeter),
                   "median_intermediate_components":rounded(np.median([stats[i]["components"] for i in active])),
                   "relative_edge_softness":rounded(np.clip(np.median(softness),.001,.035))})
    recipe={"schema":"omv.ink-matte.v1","seed":91,"direction":result["direction"],"coverage_curve":curve,
            "arrival_grid":grid.tolist(),"noise_strength":.23,"noise_octaves":4,"edge_softness":result["relative_edge_softness"],
            "target_perimeter":result["median_boundary_perimeter"],"target_components":result["median_intermediate_components"],
            "background_color":"#a4a4a4","limitations":result["limitations"]+["Procedural spatial approximation; arrival grid is coarse and does not store source imagery."]}
    # Search a bounded family of procedural fields at normalized intermediate
    # coverages. Compare boundary statistics, not pixel correspondence.
    sw=min(w,320);sh=max(32,round(h*sw/w))
    training_cov=np.quantile(cov[active],[.2,.5,.8])
    candidates=[]
    for octaves in (3,4,5,6):
        for strength in (.10,.23,.40,.60):
            candidate={**recipe,"noise_octaves":octaves,"noise_strength":strength}
            f=field(candidate,sw,sh)
            ms=[metrics(f<=np.quantile(f,float(c))) for c in training_cov]
            p=float(np.median([m["perimeter_per_diagonal"] for m in ms]))
            c=float(np.median([m["components"] for m in ms]))
            target=max(1,recipe["target_components"])
            loss=abs(math.log(max(.001,p)/max(.001,perimeter)))+.25*abs(math.log(max(1,c)/target))
            candidates.append((loss,octaves,strength,p,c))
    loss,octaves,strength,predicted_p,predicted_c=min(candidates)
    recipe.update({"noise_octaves":octaves,"noise_strength":strength})
    result["field_fit"]={"tested":len(candidates),"objective":rounded(loss),"predicted_perimeter":rounded(predicted_p),"predicted_components":rounded(predicted_c),
                         "note":"Reduced-resolution boundary-statistic fit; no source-mask pixel recovery."}
    result["recipe"]=recipe
    return result

def validate(r):
    if r.get("schema")!="omv.ink-matte.v1":raise ValueError("Invalid matte recipe")
    if r.get("direction") not in ["cover","reveal"]:raise ValueError("Invalid direction")
    if not isinstance(r.get("seed"),int) or not 0<=r["seed"]<=2**32-1:raise ValueError("Invalid seed")
    g=np.asarray(r["arrival_grid"],float);c=np.asarray(r["coverage_curve"],float)
    if g.shape!=(5,8) or not np.isfinite(g).all() or not np.all((0<=g)&(g<=1.31)):raise ValueError("Invalid arrival grid")
    if c.ndim!=2 or c.shape[1]!=2 or not 2<=len(c)<=180 or not np.isfinite(c).all() or np.min(c)<0 or np.max(c)>1 or np.any(np.diff(c[:,0])<=0):raise ValueError("Invalid coverage curve")
    if not 0<=r["noise_strength"]<=1 or not 1<=r["noise_octaves"]<=6 or not .0005<=r["edge_softness"]<=.1:raise ValueError("Invalid noise")
    if not isinstance(r["background_color"],str) or len(r["background_color"])!=7 or r["background_color"][0]!="#":raise ValueError("Invalid background")
    bytes.fromhex(r["background_color"][1:]);return r

def field(r,w,h):
    rng=np.random.default_rng(r["seed"])
    base=cv2.resize(np.array(r["arrival_grid"],np.float32),(w,h),interpolation=cv2.INTER_CUBIC)
    noise=np.zeros((h,w),np.float32)
    for i in range(r["noise_octaves"]):
        sx=4*2**i;sy=max(3,round(sx*h/w))
        z=rng.normal(0,1,(sy,sx)).astype(np.float32)
        noise+=cv2.resize(z,(w,h),interpolation=cv2.INTER_CUBIC)*(.58**i)
    noise/=max(.001,float(noise.std()))
    return base+noise*r["noise_strength"]

def render(r,w,h,fps,duration,out,background=None):
    validate(r)
    if not 64<=w<=1920 or not 64<=h<=1080 or w%2 or h%2 or not 1<=fps<=60 or not 0<duration<=30:raise ValueError("Invalid render configuration")
    f=field(r,w,h);flat=np.sort(f.ravel());n=max(1,round(duration*fps));curve=np.array(r["coverage_curve"])
    bg=np.empty((h,w,3),np.uint8);bg[:]=[int(r["background_color"][i:i+2],16) for i in (5,3,1)]
    if background:
        img=cv2.imread(str(background)); 
        if img is None or abs(img.shape[1]/img.shape[0]-w/h)>.02:raise ValueError("Background must match output aspect ratio")
        bg=cv2.resize(img,(w,h),interpolation=cv2.INTER_AREA)
    cv2.imwrite(str(out/"background.png"),bg)
    def encoder(name,pix,extra):
        return subprocess.Popen(["ffmpeg","-nostdin","-v","error","-f","rawvideo","-pix_fmt",pix,"-s",f"{w}x{h}","-r",str(fps),"-i","-","-an",*extra,str(out/name)],stdin=subprocess.PIPE)
    a=encoder("matte.mov","bgra",["-c:v","prores_ks","-profile:v","4","-pix_fmt","yuva444p10le"])
    b=encoder("preview.mp4","bgr24",["-c:v","libx264","-crf","14","-pix_fmt","yuv420p"])
    rows=[]
    try:
        for i in range(n):
            t=i/max(1,n-1);c=float(np.interp(t,curve[:,0],curve[:,1]))
            threshold=float(flat[min(len(flat)-1,max(0,round(c*(len(flat)-1))))])
            # Soft edge is in ranked-field units, scaled by spatial uncertainty.
            soft=max(.002,r["edge_softness"]*2.5)
            alpha=np.clip(.5+(threshold-f)/(2*soft),0,1)
            if c<=.0001:alpha[:]=0
            if c>=.9999:alpha[:]=1
            rgba=np.zeros((h,w,4),np.uint8);rgba[:,:,3]=np.rint(alpha*255).astype(np.uint8)
            preview=np.rint(bg.astype(np.float32)*(1-alpha[:,:,None])).astype(np.uint8)
            a.stdin.write(rgba.tobytes());b.stdin.write(preview.tobytes())
            m=metrics(alpha);rows.append({"t":rounded(t),"target_fraction":rounded(c),**m})
    finally:
        a.stdin.close();b.stdin.close();ra,rb=a.wait(),b.wait()
    if ra or rb:raise RuntimeError("Matte encoder failed")
    return {"frames":n,"fps":fps,"size":[w,h],"alpha_media":"matte.mov","preview":"preview.mp4",
            "coverage_mae":rounded(np.mean([abs(x["fraction"]-x["target_fraction"]) for x in rows])),
            "frames_metrics":rows,"note":"Coverage fit, not pixel-level source-mask accuracy."}

def main():
    p=argparse.ArgumentParser();sp=p.add_subparsers(dest="cmd",required=True)
    a=sp.add_parser("analyze");a.add_argument("video");a.add_argument("start",type=float);a.add_argument("end",type=float);a.add_argument("out",type=Path);a.add_argument("--rate",type=float,default=24);a.add_argument("--max-samples",type=int,default=120)
    a=sp.add_parser("render");a.add_argument("recipe",type=Path);a.add_argument("out",type=Path);a.add_argument("--width",type=int,required=True);a.add_argument("--height",type=int,required=True);a.add_argument("--fps",type=int,required=True);a.add_argument("--duration",type=float,required=True);a.add_argument("--background",type=Path)
    a=p.parse_args()
    if a.cmd=="analyze":
        if not 2<=a.rate<=60 or not 8<=a.max_samples<=180:raise ValueError("Invalid samples")
        frames,times,sampling=sample(a.video,a.start,a.end,a.rate,a.max_samples)
        d=analyze(frames,times);d["sampling"]=sampling
        (a.out/"analysis.json").write_text(json.dumps(d,indent=2))
        if d.get("recipe"):(a.out/"recipe.json").write_text(json.dumps(d["recipe"],indent=2))
    else:
        r=json.loads(a.recipe.read_text());d=render(r,a.width,a.height,a.fps,a.duration,a.out,a.background);(a.out/"render.json").write_text(json.dumps(d,indent=2))

if __name__=="__main__":main()

