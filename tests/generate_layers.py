"""Authored, independent v0.3 fixtures; truth is never read by analysis."""
import argparse,json,subprocess
from pathlib import Path
import cv2
import numpy as np
p=argparse.ArgumentParser();p.add_argument("out",type=Path);a=p.parse_args();a.out.mkdir(parents=True,exist_ok=False)
w,h,fps,n=320,180,24,72
rng=np.random.default_rng(98)
yy,xx=np.mgrid[:h,:w]
bg=np.stack([30+30*(np.sin(xx*.07)+1)+10*(yy%13<6), 45+18*(np.cos(yy*.12)+1)+10*(xx%21<10), 38+20*(np.sin((xx+yy)*.06)+1)],axis=2).astype(np.uint8)
cv2.imwrite(str(a.out/"truth-plate.png"),bg)
def encoder(path):
    return subprocess.Popen(["ffmpeg","-nostdin","-v","error","-f","rawvideo","-pixel_format","bgr24","-video_size",f"{w}x{h}","-framerate",str(fps),"-i","-","-c:v","libx264","-crf","10","-pix_fmt","yuv444p",str(path)],stdin=subprocess.PIPE)
q=encoder(a.out/"layers.mp4")
truth={"objects":{"one":[],"two":[]},"fps":fps,"width":w,"height":h}
for i in range(n):
    f=bg.copy();m=np.zeros((h,w),np.uint8)
    x=22+round(220*i/(n-1));y=24+round(6*np.sin(i/(n-1)*np.pi*2))
    # two fixed textured sprites, disjoint paths
    for name,x,y,rw,rh,col in [("one",x,y,40,32,(180,205,240)),("two",250-round(210*i/(n-1)),108,34,30,(225,160,100))]:
        sy,sx=np.mgrid[:rh,:rw]
        texture=np.array(col,dtype=np.int16)[None,None,:]+(10*((sx//5+sy//5)%2)-5)[:,:,None]
        texture=np.clip(texture,0,255).astype(np.uint8)
        alpha=np.ones((rh,rw),np.uint8)
        if name=="two":
            alpha=((sx-(rw-1)/2)**2/(rw/2)**2+(sy-(rh-1)/2)**2/(rh/2)**2<=1).astype(np.uint8)
        patch=f[y:y+rh,x:x+rw]
        patch[alpha>0]=texture[alpha>0]
        m[y:y+rh,x:x+rw]|=alpha
        truth["objects"][name].append({"i":i,"x":x+rw/2,"y":y+rh/2,"w":rw,"h":rh})
    q.stdin.write(f.tobytes())
    if i%6==0:cv2.imwrite(str(a.out/f"truth-mask-{i:03d}.png"),m*255)
q.stdin.close()
if q.wait():raise RuntimeError("encode layers failed")
(a.out/"truth-layers.json").write_text(json.dumps(truth,indent=2))
# authored independent dense soft luminous particles, same dark background family.
q=encoder(a.out/"particles.mp4")
pos=rng.uniform([8,8],[w-8,h-8],(52,2))
vel=rng.normal([21,11],[4,3],(52,2))
sig=rng.uniform(1.5,2.8,52);amp=rng.uniform(65,185,52)
dark=np.array([14,12,10],np.float32);rgb=np.array([1,.78,.44],np.float32)
for i in range(n):
    field=np.zeros((h,w),np.float32)
    for (x,y),s,v in zip((pos+vel*i/fps)%[w,h],sig,amp):
        r=int(np.ceil(s*4))
        x0,y0=max(0,int(x-r)),max(0,int(y-r));x1,y1=min(w,int(x+r+1)),min(h,int(y+r+1))
        sy,sx=np.mgrid[y0:y1,x0:x1]
        field[y0:y1,x0:x1]+=v*np.exp(-((sx-x)**2+(sy-y)**2)/(2*s*s))
    f=np.clip(dark+field[:,:,None]*rgb,0,255).astype(np.uint8)
    q.stdin.write(f.tobytes())
q.stdin.close()
if q.wait():raise RuntimeError("encode particles failed")
(a.out/"truth-particles.json").write_text(json.dumps({"count":52,"sigma_median_px":float(np.median(sig)),"velocity_median_px_s":np.median(vel,axis=0).tolist(),"amplitude_median":float(np.median(amp))}))
# Independently authored ragged expanding dark matte and uniform fade control.
q=encoder(a.out/"matte.mp4");u=encoder(a.out/"uniform-fade.mp4")
base=np.clip(bg.astype(np.float32)+65,0,255)
noise=cv2.resize(rng.normal(0,1,(13,21)).astype(np.float32),(w,h),interpolation=cv2.INTER_CUBIC)
field=xx/w+.15*np.sin(yy*.085)+.20*noise
truth=[]
for i in range(n):
    t=i/(n-1);threshold=-.35+1.28*t
    alpha=np.clip(.5+(threshold-field)/.045,0,1)
    img=np.rint(base*(1-alpha[:,:,None])).astype(np.uint8)
    q.stdin.write(img.tobytes());u.stdin.write(np.rint(base*(1-.85*t)).astype(np.uint8).tobytes())
    truth.append(float(np.mean(alpha>.5)))
q.stdin.close();u.stdin.close()
if q.wait() or u.wait():raise RuntimeError("matte encode failed")
(a.out/"truth-matte.json").write_text(json.dumps(truth))

