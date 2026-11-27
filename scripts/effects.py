"""OMV v0.2 offline motion segmentation and primitive-track inverse graphics.

The source is decoded only during analysis. The output contains numeric observations,
never extracted image sprites. No original layer identity or emitter is inferred.
"""
import argparse
import json
import math
from pathlib import Path
import cv2
import numpy as np
from vision import fit_curves

cv2.setNumThreads(2)


def rounded(v, n=6):
    return round(float(v), n)


def hex_color(bgr):
    return "#" + "".join(f"{int(np.clip(round(float(c)),0,255)):02x}" for c in bgr[::-1])


def sample(video, start, end, rate, max_samples):
    cap = cv2.VideoCapture(str(video))
    try:
        if not cap.isOpened():
            raise RuntimeError("Cannot open video")
        fps = float(cap.get(cv2.CAP_PROP_FPS))
        count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if not math.isfinite(fps) or fps <= 0 or count < 1:
            raise RuntimeError("Missing nominal decoder FPS/frame count")
        # Nominal CFR indexes; VFR exact PTS cannot be guaranteed by OpenCV.
        lo = max(0, math.ceil(start*fps-0.002))
        hi = min(count-1, math.ceil(end*fps-0.002)-1)
        if hi < lo:
            raise RuntimeError("No complete nominal frame within shot")
        n = min(hi-lo+1, max_samples, max(2, math.ceil((end-start)*rate)))
        ids = np.unique(np.rint(np.linspace(lo,hi,n)).astype(int))
        frames, times, decoder = [], [], []
        last = -100
        for idx in ids:
            idx = int(idx)
            if idx != last+1:
                if idx-last <= 12 and last >= 0:
                    for _ in range(idx-last-1):
                        if not cap.grab():
                            raise RuntimeError("Failed to advance decoder")
                elif not cap.set(cv2.CAP_PROP_POS_FRAMES, idx):
                    raise RuntimeError("Failed to seek decoder")
            ok, frame = cap.read()
            if not ok:
                raise RuntimeError(f"Failed to decode frame {idx}")
            h,w = frame.shape[:2]
            f = min(1., 640/max(h,w))
            if f < 1:
                frame = cv2.resize(frame,(round(w*f),round(h*f)),interpolation=cv2.INTER_AREA)
            frames.append(frame)
            times.append(rounded(idx/fps))
            t = cap.get(cv2.CAP_PROP_POS_MSEC)/1000
            decoder.append(rounded(t) if math.isfinite(t) and t >= 0 else None)
            last = idx
        return frames,times,{"fps":fps,"frame_indices":ids.tolist(),"decoder_s":decoder,
                             "max_side":640,"sample_rate_requested":rate,
                             "sample_count":len(frames),"nominal_cfr":True}
    finally:
        cap.release()


def motion_support(frames):
    h,w=frames[0].shape[:2]
    votes=np.zeros((h,w),np.float32)
    peak=np.zeros((h,w),np.float32)
    luma=[]
    for f in frames:
        luma.append(rounded(cv2.cvtColor(f,cv2.COLOR_BGR2GRAY).mean()/255))
    for a,b in zip(frames,frames[1:]):
        delta=cv2.absdiff(a,b).max(axis=2).astype(np.float32)
        # Suppress codec noise and spatially isolated changed pixels.
        d=cv2.GaussianBlur(delta,(3,3),0)
        threshold=max(8.,float(np.median(d))*2.5)
        votes+=(d>=threshold)
        peak=np.maximum(peak,d)
    freq=votes/max(1,len(frames)-1)
    mask=((freq>=max(.055,1/max(1,len(frames)-1))) & (peak>=12)).astype(np.uint8)*255
    mask=cv2.morphologyEx(mask,cv2.MORPH_CLOSE,np.ones((7,7),np.uint8))
    support=cv2.dilate(mask,np.ones((7,7),np.uint8))
    return mask,support,freq,luma


def propose_regions(mask, support, freq, limit):
    h,w=mask.shape
    n,labels,stats,_=cv2.connectedComponentsWithStats(support,8)
    regions=[]
    for x,y,rw,rh,area in stats[1:]:
        if area < max(30,h*w*.0015) or min(rw,rh)<8:
            continue
        pad=max(5,round(.08*max(rw,rh)))
        x0,y0=max(0,x-pad),max(0,y-pad)
        x1,y1=min(w,x+rw+pad),min(h,y+rh+pad)
        if min(x1-x0,y1-y0)<24: continue
        if (x1-x0)*(y1-y0)>h*w*.93: continue
        score=float(freq[y0:y1,x0:x1].sum())
        if score>0: regions.append((score,(int(x0),int(y0),int(x1),int(y1))))
    regions.sort(reverse=True)
    chosen=[]
    for score,box in regions:
        if any(iou(box,b)>.45 for _,b in chosen): continue
        chosen.append((score,box))
        if len(chosen)>=limit: break
    return chosen


def iou(a,b):
    x=max(0,min(a[2],b[2])-max(a[0],b[0])); y=max(0,min(a[3],b[3])-max(a[1],b[1]))
    return x*y/max(1,(a[2]-a[0])*(a[3]-a[1])+(b[2]-b[0])*(b[3]-b[1])-x*y)


def robust_affine(a,b,mask=None):
    """Forward/backward checked LK; fit coherent similarity, report support."""
    a=cv2.cvtColor(a,cv2.COLOR_BGR2GRAY); b=cv2.cvtColor(b,cv2.COLOR_BGR2GRAY)
    p=cv2.goodFeaturesToTrack(a,500,.012,4,mask=mask)
    if p is None or len(p)<8: return None
    q,s,_=cv2.calcOpticalFlowPyrLK(a,b,p,None,winSize=(21,21),maxLevel=3)
    if q is None or s is None: return None
    r,s2,_=cv2.calcOpticalFlowPyrLK(b,a,q,None,winSize=(21,21),maxLevel=3)
    if r is None or s2 is None: return None
    good=(s.ravel()==1)&(s2.ravel()==1)&(np.linalg.norm(p-r,axis=2).ravel()<1.3)
    p,q=p[good].reshape(-1,2),q[good].reshape(-1,2)
    if len(p)<8: return None
    mat,ins=cv2.estimateAffinePartial2D(p,q,method=cv2.RANSAC,ransacReprojThreshold=1.5,maxIters=1000,confidence=.99)
    if mat is None or ins is None or not np.isfinite(mat).all(): return None
    ratio=float(ins.mean()); scale=float(np.hypot(mat[0,0],mat[1,0]))
    if ratio<.6 or not .65<scale<1.55: return None
    pred=p@mat[:,:2].T+mat[:,2]
    h,w=a.shape; center=np.array([w/2,h/2])
    shift=mat[:,:2]@center+mat[:,2]-center
    return {"scale":rounded(scale),"rotation_deg":rounded(math.degrees(math.atan2(mat[1,0],mat[0,0])),4),
            "shift_normalized":[rounded(shift[0]/w),rounded(shift[1]/h)],"inlier_ratio":rounded(ratio,4),
            "tracked_points":len(p),"median_residual_normalized":rounded(np.median(np.linalg.norm(pred-q,axis=1))/max(w,h))}


def region_motion(frames,times,box,mask,use_mask):
    x,y,x1,y1=box; h,w=frames[0].shape[:2]
    crops=[f[y:y1,x:x1] for f in frames]
    local=mask[y:y1,x:x1] if use_mask else None
    # Bound motion curve samples independently of primitive tracking sample count.
    idx=np.unique(np.rint(np.linspace(0,len(crops)-1,min(64,len(crops)))).astype(int)).tolist()
    pairs=[]
    for a,b in zip(idx,idx[1:]):
        fit=robust_affine(crops[a],crops[b],local)
        pairs.append({"from_s":times[a],"to_s":times[b],"affine":fit})
    curve=fit_curves(pairs,x1-x,y1-y)
    net=robust_affine(crops[0],crops[-1],local) if len(crops)>1 else None
    coverage=sum(p["affine"] is not None for p in pairs)/max(1,len(pairs))
    trajectory=curve.get("trajectory",[])
    if trajectory:
        # Store full-canvas translation units, not ROI-relative coordinates.
        for p in trajectory:
            p["dx_canvas"]=rounded(p["shift_x"]*(x1-x)/w)
            p["dy_canvas"]=rounded(p["shift_y"]*(y1-y)/h)
    return {"roi":[rounded(x/w),rounded(y/h),rounded((x1-x)/w),rounded((y1-y)/h)],
            "coverage":rounded(coverage),"net_affine":net,"curve":curve,
            "status":"coherent-motion-candidate" if trajectory and coverage>=.9 else "uncertain",
            "feature_mask":"temporal-activity" if use_mask else "none"}


def group_motion(regions,frames,times,support):
    """Group disjoint regions when their full-canvas endpoint transforms agree.

    This is geometric compatibility, not proof of a shared authored layer.
    """
    h,w=frames[0].shape[:2]
    def signature(r):
        m=r["net_affine"]; x,y,rw,rh=r["roi"]
        if not m or r["status"]!="coherent-motion-candidate": return None
        if abs(m["scale"]-1)<.02 and abs(m["rotation_deg"])<1 and np.linalg.norm(np.array(m["shift_normalized"])*[rw,rh])<.012:return None
        a=math.radians(m["rotation_deg"])
        mat=m["scale"]*np.array([[math.cos(a),-math.sin(a)],[math.sin(a),math.cos(a)]])
        center=np.array([(x+rw/2)*w,(y+rh/2)*h])
        shift=np.array(m["shift_normalized"])*[rw*w,rh*h]
        intercept=(center+shift-mat@center)/[w,h]
        return m["scale"],m["rotation_deg"],intercept
    groups=[]
    for r in regions:
        sig=signature(r)
        if sig is None:continue
        def compatible(g):
            for _,s in g:
                if abs(sig[0]-s[0])>.035 or abs(sig[1]-s[1])>2 or np.linalg.norm(sig[2]-s[2])>.022:return False
            return True
        match=next((g for g in groups if compatible(g)),None)
        if match is None:groups.append([(r,sig)])
        else:match.append((r,sig))
    result=[]
    for g in groups:
        if len(g)<2:continue
        boxes=[r["roi"] for r,_ in g]
        x0=max(0,round(min(b[0] for b in boxes)*w));y0=max(0,round(min(b[1] for b in boxes)*h))
        x1=min(w,round(max(b[0]+b[2] for b in boxes)*w));y1=min(h,round(max(b[1]+b[3] for b in boxes)*h))
        region=region_motion(frames,times,(x0,y0,x1,y1),support,True)
        result.append({"id":f"group_{len(result)+1:02d}","members":[r["id"] for r,_ in g],**region,
                       "note":"Endpoint compatibility and joint refit; layer identity remains unknown."})
    return result


def background(frame):
    h,w=frame.shape[:2]; b=max(2,round(min(h,w)*.035))
    edge=np.concatenate((frame[:b].reshape(-1,3),frame[-b:].reshape(-1,3),
                         frame[:, :b].reshape(-1,3),frame[:,-b:].reshape(-1,3)))
    # Mode of quantized colors on border rather than median of mixed colors.
    q=(edge//16).astype(np.int32); keys=q[:,0]+16*q[:,1]+256*q[:,2]
    mode=np.argmax(np.bincount(keys,minlength=4096))
    color=np.median(edge[keys==mode],axis=0)
    ed=np.max(np.abs(edge.astype(np.float32)-color),axis=1)
    d=np.max(np.abs(frame.astype(np.float32)-color),axis=2)
    return color,float(np.mean(ed<=18)),float(np.mean(d<=18))


def components(frame,bg):
    h,w=frame.shape[:2]
    d=np.max(np.abs(frame.astype(np.float32)-bg),axis=2)
    mask=(d>=22).astype(np.uint8)
    n,lab,stats,centers=cv2.connectedComponentsWithStats(mask,8)
    detections=[]
    unsupported=0
    for i,(x,y,rw,rh,area) in enumerate(stats[1:],1):
        if area<8: continue
        if x==0 or y==0 or x+rw>=w or y+rh>=h or area>h*w*.35:
            unsupported+=int(area);continue
        sub=(lab[y:y+rh,x:x+rw]==i).astype(np.uint8)
        if min(rw,rh)<3:
            unsupported+=int(area);continue
        contours,_=cv2.findContours(sub,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)
        c=max(contours,key=cv2.contourArea); peri=cv2.arcLength(c,True)
        fill=area/(rw*rh)
        aspect=min(rw,rh)/max(rw,rh)
        circ=4*math.pi*cv2.contourArea(c)/max(1,peri*peri)
        pixels=frame[y:y+rh,x:x+rw][sub>0].astype(np.float32)
        distances=np.max(np.abs(pixels-bg),axis=1)
        inner=pixels[distances>=np.quantile(distances,.45)]
        col=np.median(inner,axis=0)
        spread=float(np.median(np.max(np.abs(inner-col),axis=1)))
        if spread>13 or len(inner)<4:
            unsupported+=int(area);continue
        kind=None
        if fill>=.91 and min(rw,rh)>=7:
            kind="rectangle"
        elif .55<=fill<=.88 and (circ>=.64 or (max(rw,rh)<=10 and aspect>=.66)) and aspect>=.5:
            kind="ellipse"
        if kind is None:
            unsupported+=int(area);continue
        # Pixel centers + bounding extents in canvas coordinates.
        detections.append({"kind":kind,"x":rounded((x+rw/2)/w),"y":rounded((y+rh/2)/h),
                           "w":rounded(rw/w),"h":rounded(rh/h),"bgr":col.tolist(),
                           "area":int(area),"fill":rounded(fill),"contrast":rounded(np.max(np.abs(col-bg)))})
    detections.sort(key=lambda r:r["area"],reverse=True)
    return detections[:256],unsupported+sum(r["area"] for r in detections[256:]),int(mask.sum())


def track_detections(rows,times,bg,w,h):
    tracks=[]; active=[]
    for index,ds in enumerate(rows):
        edges=[]
        for ti in active:
            pts=tracks[ti]["samples"]; last=pts[-1]
            if index-last["i"]>1: continue  # never bridge invisible observations
            dt=times[index]-last["t"]
            pred=np.array([last["x"],last["y"]])
            if len(pts)>=2:
                prev=pts[-2]; span=max(.00001,last["t"]-prev["t"])
                pred+=np.array([last["x"]-prev["x"],last["y"]-prev["y"]])*dt/span
            for j,d in enumerate(ds):
                if d["kind"]!=last["kind"]: continue
                dist=np.linalg.norm((np.array([d["x"],d["y"]])-pred)*[w,h])/max(w,h)
                delta=np.linalg.norm((np.array([d["x"]-last["x"],d["y"]-last["y"]]))*[w,h])/max(w,h)
                ratio=max(d["w"]/last["w"],last["w"]/d["w"],d["h"]/last["h"],last["h"]/d["h"])
                v1=np.array(d["bgr"])-bg; v2=np.array(last["bgr"])-bg
                chroma=np.linalg.norm(v1/max(1,np.linalg.norm(v1))-v2/max(1,np.linalg.norm(v2)))
                if dist>max(.018,1.25*dt) or delta>max(.025,1.8*dt) or ratio>1.85 or chroma>.30: continue
                cost=dist+.035*math.log(ratio)+.04*chroma
                edges.append((float(cost),ti,j))
        edges.sort()
        alternatives={}
        for c,ti,j in edges:
            alternatives.setdefault(ti,[]).append((c,j))
        used_t=set(); used_d=set(); next_active=[]
        for cost,ti,j in edges:
            if ti in used_t or j in used_d: continue
            # If another unmatched detection is almost equally plausible, abstain.
            if any(jj!=j and jj not in used_d and c<cost+.003 for c,jj in alternatives[ti]): continue
            tracks[ti]["samples"].append({**ds[j],"i":index,"t":times[index]})
            used_t.add(ti);used_d.add(j);next_active.append(ti)
        for j,d in enumerate(ds):
            if j not in used_d and len(tracks)<1024:
                tracks.append({"id":"track_%04d"%(len(tracks)+1),"samples":[{**d,"i":index,"t":times[index]}]})
                next_active.append(len(tracks)-1)
        active=next_active
    accepted=[]; rejected=0
    for tr in tracks:
        pts=tr["samples"]
        if len(pts)<max(3,min(5,len(times))):
            rejected+=len(pts);continue
        colors=np.array([p["bgr"] for p in pts]); contrast=np.linalg.norm(colors-bg,axis=1)
        best=colors[contrast>=np.quantile(contrast,.75)].mean(axis=0)
        vec=best-bg; den=float(vec@vec)
        if den<400:
            rejected+=len(pts);continue
        alpha=np.clip((colors-bg)@vec/den,0,1)
        err=np.linalg.norm(colors-(bg+alpha[:,None]*vec),axis=1)
        if np.quantile(err,.9)>24:
            rejected+=len(pts);continue
        # Relative opacity: brightest observed appearance is normalized to 1.
        # Without a clean background the absolute alpha is not identifiable.
        samples=[]
        for p,a in zip(pts,alpha):
            samples.append({k:p[k] for k in ["i","t","x","y","w","h"]}|{"opacity":rounded(a)})
        widths=np.array([p["w"] for p in pts])*w; heights=np.array([p["h"] for p in pts])*h
        sizes=np.sqrt(widths*heights)/max(w,h)
        # A subpixel-per-frame particle may have a median instantaneous speed
        # of zero after raster quantization. Use >=0.2-second displacement.
        speed=[]
        velocities=[]
        j=1
        for i,a in enumerate(pts[:-1]):
            j=max(i+1,j)
            while j+1<len(pts) and pts[j]["t"]-a["t"]<.2:
                j+=1
            b=pts[j];dt=b["t"]-a["t"]
            if dt<.10: continue
            vx=(b["x"]-a["x"])/dt;vy=(b["y"]-a["y"])/dt
            velocities.append([vx,vy])
            speed.append(math.hypot(vx*w,vy*h)/max(w,h))
        if not speed:
            a,b=pts[0],pts[-1];dt=max(.001,b["t"]-a["t"])
            vx=(b["x"]-a["x"])/dt;vy=(b["y"]-a["y"])/dt
            velocities=[[vx,vy]];speed=[math.hypot(vx*w,vy*h)/max(w,h)]
        accepted.append({"id":tr["id"],"kind":pts[0]["kind"],"color":hex_color(best),
                         "samples":samples,"coverage":rounded(len(pts)/len(times)),
                         "median_size":rounded(np.median(sizes)),"median_speed":rounded(np.median(speed)),
                         "median_velocity_canvas_per_s":[rounded(v) for v in np.median(velocities,axis=0)],
                         "particle_candidate":bool(pts[0]["kind"]=="ellipse" and np.median(sizes)<.036 and np.median(speed)>.012),
                         "opacity_basis":"relative-to-brightest-observation",
                         "color_residual_p90":rounded(np.quantile(err,.9))})
    return accepted,rejected


def analyze_shot(video,shot,rate,max_samples,max_regions):
    frames,times,sampling=sample(video,shot["start"],shot["end"],rate,max_samples)
    h,w=frames[0].shape[:2]
    mask,support,freq,luma=motion_support(frames)
    regions=propose_regions(mask,support,freq,max_regions)
    global_motion=region_motion(frames,times,(0,0,w,h),mask,False)
    local=[]
    for i,(score,box) in enumerate(regions,1):
        r=region_motion(frames,times,box,support,True)
        local.append({"id":f"region_{i:02d}","activity":rounded(score/(h*w)),**r})
    groups=group_motion(local,frames,times,support)
    bgs=[background(f) for f in frames]
    bg=np.median(np.array([r[0] for r in bgs]),axis=0)
    stable=all(np.max(np.abs(r[0]-bg))<=16 and r[1]>=.82 and r[2]>=.55 for r in bgs)
    tracks=[]; pixel_coverage=None; particle_summary=None; status="unsupported-background"
    if stable:
        detected=[components(f,bg) for f in frames]
        tracks,rejected=track_detections([x[0] for x in detected],times,bg,w,h)
        # Account for unsupported shapes and rejected tracks by foreground area, not just count.
        accepted_keys={(s["i"],s["x"],s["y"],t["kind"]) for t in tracks for s in t["samples"]}
        total=sum(x[2] for x in detected)
        represented=sum(d["area"] for i,x in enumerate(detected) for d in x[0] if (i,d["x"],d["y"],d["kind"]) in accepted_keys)
        pixel_coverage=rounded(represented/max(1,total))
        status="primitive-candidates" if tracks else "no-supported-tracks"
        particle=[t for t in tracks if t["particle_candidate"]]
        if len(particle)>=4:
            counts=[sum(any(p["i"]==i for p in t["samples"]) for t in particle) for i in range(len(times))]
            velocities=[t["median_velocity_canvas_per_s"] for t in particle]
            particle_summary={"kind":"sparse-moving-point-field-candidate","track_count":len(particle),"median_visible":rounded(np.median(counts)),
                              "max_visible":max(counts),"median_size":rounded(np.median([t["median_size"] for t in particle])),
                              "median_speed":rounded(np.median([t["median_speed"] for t in particle])),
                              "median_velocity_canvas_per_s":[rounded(v) for v in np.median(velocities,axis=0)],
                              "observed_lifetime_median_s":rounded(np.median([t["samples"][-1]["t"]-t["samples"][0]["t"] for t in particle])),
                              "note":"Visible tracks, not inferred emitter settings or true birth/death times."}
    # Large whole-frame intensity changes are observations, not a confirmed flash/dissolve.
    luma_events=[{"t0":times[i-1],"t1":times[i],"delta":rounded(luma[i]-luma[i-1])} for i in range(1,len(times)) if abs(luma[i]-luma[i-1])>.12]
    return {"id":shot["id"],"start":shot["start"],"end":shot["end"],"sampling":sampling,
            "global_motion":global_motion,"regions":local,"motion_groups":groups,"active_pixel_fraction":rounded(np.mean(mask>0)),
            "primitive_status":status,"background":hex_color(bg) if stable else None,
            "flat_background_support":rounded(min(r[2] for r in bgs)),
            "foreground_pixel_coverage":pixel_coverage,"tracks":tracks,
            "particle_field":particle_summary,"luma_events":luma_events,
            "warnings":["Nominal CFR frame indexing, not exact VFR PTS.",
                        "Motion regions and primitive tracks are image-space hypotheses; no hidden editable layer recovery.",
                        "Foreground model only supports isolated flat-color rectangles and ellipses on a stable flat background.",
                        "Opacity is relative to the brightest observed color; occlusions and original z-order cannot be inferred."]}


def main():
    p=argparse.ArgumentParser()
    p.add_argument("video");p.add_argument("ir",type=Path);p.add_argument("out",type=Path)
    p.add_argument("--shot",action="append");p.add_argument("--rate",type=float,default=24)
    p.add_argument("--max-samples",type=int,default=120);p.add_argument("--max-regions",type=int,default=5)
    p.add_argument("--source-hash",required=True);p.add_argument("--ir-hash",required=True)
    args=p.parse_args()
    if not 2<=args.rate<=60 or not 8<=args.max_samples<=240 or not 1<=args.max_regions<=8:
        raise ValueError("Invalid bounded analysis configuration")
    ir=json.loads(args.ir.read_text()); shots=ir["shots"]
    if args.shot:
        ids=set(args.shot);shots=[s for s in shots if s["id"] in ids]
        if len(shots)!=len(ids):raise ValueError("Unknown shot")
    output={"schema":"omv.effects.v1","source_hash":args.source_hash,"ir_hash":args.ir_hash,
            "config":{"rate":args.rate,"max_samples":args.max_samples,"max_regions":args.max_regions},
            "shots":[]}
    for shot in shots:
        try:
            r=analyze_shot(args.video,shot,args.rate,args.max_samples,args.max_regions)
            output["shots"].append(r)
            print(shot["id"],len(r["regions"]),"regions",len(r["tracks"]),"tracks",flush=True)
        except Exception as e:
            output["shots"].append({"id":shot["id"],"start":shot["start"],"end":shot["end"],"error":str(e)})
            print(shot["id"],"ERROR",str(e),flush=True)
        tmp=args.out.with_suffix(".tmp")
        tmp.write_text(json.dumps(output,ensure_ascii=False,indent=2))
        tmp.replace(args.out)
    if not any("error" not in s for s in output["shots"]):raise RuntimeError("No shot analyzed successfully")


if __name__=="__main__":
    main()

