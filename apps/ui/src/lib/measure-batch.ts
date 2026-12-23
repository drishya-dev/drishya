/**
 * Measures many blocks for the price of one layout.
 *
 * A clamp or a card body reads the real layout of its text and then writes the height it found. Done card by card, every
 * write makes the browser lay the page out again for the next card's read, so mounting a row of cards while scrolling cost a
 * layout per card. Here all blocks of a commit are read first and written after, in the same frame and before paint.
 */
export interface Measure {
  /** 0 changes sizes (a line clamp); 1 depends on them (the card body around it). */
  readonly stage:0|1;
  /** Undo what an earlier measure wrote, where that would change the reading. */
  prepare?():void;
  /** Reads layout, writes nothing, and returns what to write. */
  read():(()=>void)|undefined;
}

const waiting:[Set<Measure>,Set<Measure>]=[new Set(),new Set()];
let queued=false,frame=0;

/** Runs every waiting measure now. History calls it before measuring its own rows. */
export function flushMeasures():void {
  queued=false;
  for(const jobs of waiting){
    if(!jobs.size)continue;
    const batch=[...jobs];jobs.clear();
    for(const job of batch)job.prepare?.();
    const writes=batch.map(job=>job.read());
    for(const write of writes)write?.();
  }
}

/** From a layout effect: measured at the end of this commit, before paint. */
export function measureSoon(job:Measure):void {
  waiting[job.stage].add(job);
  if(!queued){queued=true;queueMicrotask(()=>{if(queued)flushMeasures();});}
}

const nextFrame=new Set<Measure>();
/** After a change that may repeat within a frame (a resize, new text): measured once, in the next frame. */
export function measureNextFrame(job:Measure):void {
  nextFrame.add(job);
  if(!frame)frame=requestAnimationFrame(()=>{
    frame=0;
    for(const item of nextFrame)waiting[item.stage].add(item);
    nextFrame.clear();flushMeasures();
  });
}

export function cancelMeasure(job:Measure):void {waiting[job.stage].delete(job);nextFrame.delete(job);}

// One observer for all blocks: it reports every block that changed in one call, so they are measured together too.
const resized=new Map<Element,()=>void>();
let observer:ResizeObserver|undefined;
export function onResize(element:Element,changed:()=>void):()=>void {
  observer??=new ResizeObserver(entries=>{for(const entry of entries)resized.get(entry.target)?.();if(queued)flushMeasures();});
  resized.set(element,changed);observer.observe(element);
  return()=>{if(resized.get(element)===changed){resized.delete(element);observer!.unobserve(element);}};
}
