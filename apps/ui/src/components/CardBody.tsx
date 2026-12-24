import {useLayoutEffect,useRef,type ReactNode} from 'react';
import {followScroll,markScrolled,visualLines} from '../lib/line-clamp.tsx';
import {cancelMeasure,measureNextFrame,measureSoon,onResize,type Measure} from '../lib/measure-batch.ts';
import './card-content.css';

/**
 * UI-46: the body of a collapsed card. A card has a fixed height class; when its content is taller, the old layout simply clipped
 * wherever the box ended, often through the middle of a line. Here the body is cut at the last line that fits whole, halfway
 * through the leading below it, and that line fades; the rest shows when the reader scrolls the body, which works at rest (#587).
 * Expand opens everything. Hover reading lifts the cut.
 */
export function CardBody({children}:{children:ReactNode}) {
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const body=ref.current;
    if(!body)return;
    const measure:Measure={stage:1,prepare(){body.removeAttribute('data-cut');},read(){
      // Everything reported up to here is in this reading, the clamps just written included.
      mutations.takeRecords();
      // The cut is drawn for the resting (unscrolled) position: a body the reader has scrolled is measured as if at its top.
      const shift=body.scrollTop,resting=()=>markScrolled(body,shift);
      if(body.scrollHeight<=body.clientHeight+1)return resting;
      const box=body.getBoundingClientRect(),style=getComputedStyle(body);
      // The area a line may occupy: the body's box less the bottom padding that keeps the card's inner rhythm.
      const limit=box.top+body.clientHeight-Math.min(parseFloat(style.paddingBottom)||0,10);
      const lines=visualLines(body,true).map(l=>({top:l.top+shift,bottom:l.bottom+shift})).filter(l=>l.top>=box.top-1);
      let keep=-1;
      for(let i=0;i<lines.length;i++)if(lines[i]!.bottom<=limit+0.5)keep=i;
      if(keep<0||keep===lines.length-1)return resting;
      const cut=(lines[keep]!.bottom+lines[keep+1]!.top)/2-box.top,fade=lines[keep]!.bottom-lines[keep]!.top;
      return()=>{
        body.style.setProperty('--card-cut',`${Math.round(cut)}px`);
        body.style.setProperty('--card-cut-fade',`${Math.round(fade)}px`);
        body.setAttribute('data-cut','');
        resting();
      };
    }};
    const mutations=new MutationObserver(()=>measureNextFrame(measure));
    mutations.observe(body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['data-clamped']});
    measureSoon(measure);
    const unobserve=onResize(body,()=>measureNextFrame(measure)),unfollow=followScroll(body);
    return()=>{cancelMeasure(measure);mutations.disconnect();unobserve();unfollow();};
  });
  return <div ref={ref} className="op-body">{children}</div>;
}
