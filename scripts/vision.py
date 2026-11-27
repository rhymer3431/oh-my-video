"""Deterministic local shot measurement. All times are seconds, geometry is normalized."""
import argparse
import json
import math
from pathlib import Path

import cv2
import numpy as np

cv2.setNumThreads(2)


def read_at(cap, t):
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000.0)
    ok, frame = cap.read()
    if not ok or frame is None:
        raise RuntimeError(f"Cannot decode frame at requested t={t:.3f}")
    # Keep spatial ratio; cap visual evidence resolution.
    h, w = frame.shape[:2]
    scale = min(1.0, 720.0 / max(h, w))
    if scale < 1:
        frame = cv2.resize(frame, (max(1, round(w * scale)), max(1, round(h * scale))),
                           interpolation=cv2.INTER_AREA)
    actual = float(cap.get(cv2.CAP_PROP_POS_MSEC)) / 1000.0
    # Decoder timestamps are best-effort; never label a failed seek as exact.
    return frame, actual if math.isfinite(actual) and actual >= 0 else None


def gray(frame):
    return cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)


def affine(a, b):
    a, b = gray(a), gray(b)
    p = cv2.goodFeaturesToTrack(a, maxCorners=240, qualityLevel=.015, minDistance=5)
    if p is None or len(p) < 6:
        return None
    q, status, _ = cv2.calcOpticalFlowPyrLK(a, b, p, None)
    if q is None or status is None:
        return None
    sel = status.ravel() == 1
    p, q = p[sel].reshape(-1, 2), q[sel].reshape(-1, 2)
    if len(p) < 6:
        return None
    mat, inliers = cv2.estimateAffinePartial2D(p, q, method=cv2.RANSAC, ransacReprojThreshold=2.0)
    if mat is None or inliers is None or not np.isfinite(mat).all():
        return None
    h, w = a.shape
    center = np.array([w / 2, h / 2])
    shift = mat[:, :2] @ center + mat[:, 2] - center
    ratio = float(inliers.mean())
    scale = float(np.hypot(mat[0, 0], mat[1, 0]))
    if not (0.5 < scale < 2 and ratio >= .35):
        return None
    pred = p @ mat[:, :2].T + mat[:, 2]
    residual = np.linalg.norm(q - pred, axis=1)
    return {
        "scale": round(scale, 6), "rotation_deg": round(math.degrees(math.atan2(mat[1, 0], mat[0, 0])), 4),
        "shift_normalized": [round(float(shift[0]/w), 6), round(float(shift[1]/h), 6)],
        "inlier_ratio": round(ratio, 4), "tracked_points": len(p),
        "median_residual_normalized": round(float(np.median(residual)/max(w,h)), 6),
    }


def crop_region(frame, roi):
    if roi is None:
        return frame
    h, w = frame.shape[:2]
    x, y, rw, rh = roi
    x0,y0 = round(x*w),round(y*h)
    x1,y1 = min(w,round((x+rw)*w)),min(h,round((y+rh)*h))
    if x1-x0<24 or y1-y0<24:
        raise ValueError("ROI too small for reliable tracking at evidence resolution")
    return frame[y0:y1,x0:x1]


def fit_curves(fits, width, height):
    """Fit candidate curves only over an unbroken reliable similarity path."""
    if len(fits)<4 or any(x["affine"] is None for x in fits):
        return {"status":"insufficient-contiguous-motion-evidence"}
    total=np.eye(2)
    shift=np.zeros(2)
    times=[fits[0]["from_s"]]
    values=[[1.,0.,0.,0.]]
    for pair in fits:
        m=pair["affine"]
        if m["inlier_ratio"]<.6:
            return {"status":"low-inlier-ratio"}
        a=math.radians(m["rotation_deg"])
        mat=m["scale"]*np.array([[math.cos(a),-math.sin(a)],[math.sin(a),math.cos(a)]])
        shift=mat@shift+np.array(m["shift_normalized"])*[width,height]
        total=mat@total
        values.append([float(np.hypot(total[0,0],total[1,0])),shift[0]/width,shift[1]/height,
                       math.degrees(math.atan2(total[1,0],total[0,0]))])
        times.append(pair["to_s"])
    times=np.array(times)
    if times[-1]<=times[0]:
        return {"status":"insufficient-time-span"}
    t=(times-times[0])/(times[-1]-times[0])
    curves={"linear":t,"cubic_in":t**3,"cubic_out":1-(1-t)**3,
            "cubic_in_out":np.where(t<.5,4*t**3,1-(-2*t+2)**3/2)}
    v=np.array(values)
    results={}
    for i,(name,minimum) in enumerate(zip(["scale","shift_x","shift_y","rotation_deg"],[.02,.02,.02,2.])):
        delta=float(v[-1,i]-v[0,i])
        if abs(delta)<minimum:
            results[name]={"status":"small-net-change","net_delta":round(delta,6)}
            continue
        measured=(v[:,i]-v[0,i])/delta
        errors=sorted((float(np.sqrt(np.mean((measured-curve)**2))),key) for key,curve in curves.items())
        best,second=errors[:2]
        results[name]={"status":"candidate-fit" if best[0]<.18 and second[0]-best[0]>.02 else "ambiguous",
                       "candidate":best[1],"normalized_rmse":round(best[0],6),
                       "runner_up":second[1],"runner_up_rmse":round(second[0],6),
                       "net_delta":round(delta,6)}
    return {"status":"estimated","parameters":results,
            "trajectory":[{"t":round(float(t),6),"scale":round(float(p[0]),6),
                           "shift_x":round(float(p[1]),6),"shift_y":round(float(p[2]),6),
                           "rotation_deg":round(float(p[3]),4)} for t,p in zip(times,values)]}


def measure(video, start, end, output, max_frames=5, roi=None):
    if not (0 <= start < end and 1 <= max_frames <= 8):
        raise ValueError("Invalid shot range or frame budget")
    output.mkdir(parents=True, exist_ok=True)
    cap = cv2.VideoCapture(str(video))
    if not cap.isOpened():
        raise RuntimeError("Cannot open reference")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    stop = max(start, end - max(.001, 1/fps))
    times = np.linspace(start, stop, min(36, max(1, math.ceil((end-start)*8)+1)))
    times = sorted(set(round(float(t), 6) for t in times))
    frames, actual = [], []
    try:
        for t in times:
            f, at = read_at(cap, t)
            frames.append(crop_region(f,roi))
            actual.append(at)
    finally:
        cap.release()
    diffs = [0.]
    fits = []
    for i in range(1, len(frames)):
        a, b = frames[i-1], frames[i]
        diff = float(cv2.absdiff(gray(a), gray(b)).mean()/255)
        diffs.append(diff)
        fit = affine(a,b)
        fits.append({"from_s":times[i-1],"to_s":times[i],"mad":round(diff,6),"affine":fit})
    # Prioritize beginning, end, high-change samples, and temporally separated views.
    chosen = {0}
    if max_frames >= 2:
        chosen.add(len(times)-1)
    while len(chosen) < min(max_frames,len(times)):
        def priority(i):
            novelty = max(diffs[i], diffs[i+1] if i+1<len(diffs) else 0)
            distance = min(abs(times[i]-times[j]) for j in chosen) / max(end-start,.001)
            return novelty + .18 * distance
        chosen.add(max((i for i in range(len(times)) if i not in chosen),key=priority))
    saved = []
    for i in sorted(chosen):
        p = output / ("frame_%03d.jpg" % i)
        if not cv2.imwrite(str(p),frames[i],[cv2.IMWRITE_JPEG_QUALITY,88]):
            raise RuntimeError("Cannot save frame")
        saved.append({"file":p.name,"requested_s":times[i],"decoder_s":actual[i],"change":round(diffs[i],6)})
    reliable = [x["affine"] for x in fits if x["affine"] is not None]
    net = affine(frames[0], frames[-1]) if len(frames)>1 else None
    return {
        "schema":"omv.motion.v2","start_s":start,"end_s":end,"sample_count":len(times),
        "roi_normalized":roi or [0.,0.,1.,1.],
        "sampling":"bounded temporal scan + pixel change + temporal coverage",
        "frames":saved,"pairs":fits,"net_affine":net,
        "reliable_pairs":len(reliable),"pair_count":len(fits),
        "easing_fit":fit_curves(fits,frames[0].shape[1],frames[0].shape[0]),
        "limitations":["Approximate decoder seeks; not exact PTS analysis.",
                       "Similarity transform is relative to selected ROI; does not identify a layer or camera.",
                       "Curve fitting gives candidate families, not the original authored easing.",
                       "No individual particle or original editable layer is recovered."],
    }


def ssim(a,b):
    a,b = a.astype(np.float32),b.astype(np.float32)
    c1,c2=(.01*255)**2,(.03*255)**2
    ma,mb=cv2.GaussianBlur(a,(7,7),1.2),cv2.GaussianBlur(b,(7,7),1.2)
    va=cv2.GaussianBlur(a*a,(7,7),1.2)-ma*ma
    vb=cv2.GaussianBlur(b*b,(7,7),1.2)-mb*mb
    cov=cv2.GaussianBlur(a*b,(7,7),1.2)-ma*mb
    return float(np.clip(np.mean(((2*ma*mb+c1)*(2*cov+c2))/((ma*ma+mb*mb+c1)*(va+vb+c2))),-1,1))


def compare(reference,candidate,ir,samples):
    a,b=cv2.VideoCapture(str(reference)),cv2.VideoCapture(str(candidate))
    if not a.isOpened() or not b.isOpened():
        raise RuntimeError("Cannot open reference/candidate")
    def duration(cap):
        return float(cap.get(cv2.CAP_PROP_FRAME_COUNT)/max(.001,cap.get(cv2.CAP_PROP_FPS)))
    da,db=duration(a),duration(b)
    report=[]
    try:
        for shot in ir["shots"]:
            start,end=shot["start"],shot["end"]
            ts=np.linspace(start,max(start,end-1/max(ir["source"]["fps"],1)),samples)
            rows=[]
            previous=None
            for t in sorted(set(round(float(x),6) for x in ts)):
                if t>=min(da,db)-.0001:
                    rows.append({"t":t,"missing":True})
                    continue
                try:
                    aa,_=read_at(a,t);bb,_=read_at(b,t)
                except RuntimeError:
                    rows.append({"t":t,"missing":True})
                    continue
                if abs(aa.shape[1]/aa.shape[0]-bb.shape[1]/bb.shape[0])>.02:
                    rows.append({"t":t,"missing":True,"reason":"aspect mismatch"})
                    continue
                bb=cv2.resize(bb,(aa.shape[1],aa.shape[0]),interpolation=cv2.INTER_AREA)
                ga,gb=gray(aa),gray(bb)
                row={"t":t,"ssim":round(ssim(ga,gb),6),"mae":round(float(cv2.absdiff(aa,bb).mean()/255),6)}
                if previous:
                    pa,pb=previous
                    energy_a=float(cv2.absdiff(ga,pa).mean()/255)
                    energy_b=float(cv2.absdiff(gb,pb).mean()/255)
                    row["temporal_change_error"]=round(abs(energy_a-energy_b),6)
                previous=(ga,gb);rows.append(row)
            valid=[r for r in rows if "ssim" in r]
            def mean(key):
                values=[r[key] for r in valid if key in r]
                return round(float(np.mean(values)),6) if values else None
            report.append({"id":shot["id"],"start":start,"end":end,"coverage":len(valid)/len(rows),
                           "mean_ssim":mean("ssim"),"mean_mae":mean("mae"),"temporal_change_error":mean("temporal_change_error"),"samples":rows})
    finally:
        a.release();b.release()
    n=sum(len(r["samples"]) for r in report)
    valid=[v for r in report for v in r["samples"] if "ssim" in v]
    return {"schema":"omv.pixel-qa.v1","reference_duration":da,"candidate_duration":db,
            "duration_error_s":abs(da-db),"coverage":len(valid)/max(n,1),
            "mean_ssim":float(np.mean([r["ssim"] for r in valid])) if valid else None,
            "mean_mae":float(np.mean([r["mae"] for r in valid])) if valid else None,
            "shots":report,
            "limitations":["Same-content, time-aligned comparison only. Not a semantic style or editable-layer metric.",
                           "Sparse samples cannot prove frame-perfect reconstruction; audio not evaluated here."]}


def main():
    p=argparse.ArgumentParser()
    sp=p.add_subparsers(dest="command",required=True)
    m=sp.add_parser("measure");m.add_argument("video");m.add_argument("start",type=float);m.add_argument("end",type=float);m.add_argument("out",type=Path);m.add_argument("--frames",type=int,default=5);m.add_argument("--roi",nargs=4,type=float)
    c=sp.add_parser("compare");c.add_argument("reference");c.add_argument("candidate");c.add_argument("ir",type=Path);c.add_argument("out",type=Path);c.add_argument("--samples",type=int,default=5)
    args=p.parse_args()
    if args.command=="measure":
        roi=args.roi
        if roi is not None and (not all(math.isfinite(n) for n in roi) or min(roi[:2])<0 or min(roi[2:])<=0 or roi[0]+roi[2]>1.000001 or roi[1]+roi[3]>1.000001):
            raise ValueError("ROI must be normalized x,y,w,h inside frame")
        result=measure(args.video,args.start,args.end,args.out,args.frames,roi);target=args.out/"motion.json"
    else:
        if not 2<=args.samples<=20:
            raise ValueError("samples must be 2..20")
        result=compare(args.reference,args.candidate,json.loads(args.ir.read_text()),args.samples);target=args.out
    target.parent.mkdir(parents=True,exist_ok=True)
    tmp=target.with_suffix(".tmp");tmp.write_text(json.dumps(result,ensure_ascii=False,indent=2));tmp.replace(target)

if __name__=="__main__":
    main()

