import assert from "node:assert/strict";

// An OOM notification is asynchronous in WebGPU. Dispatch a real event
// type on the actual device without deliberately exhausting the host.
function notifyDevice(stale, validation) {
  const view=document.querySelector(".viewport");
  const canvas=[...view.querySelectorAll("canvas")].find(c=>!c.hidden&&c.getContext("webgpu")?.getConfiguration());
  const current=canvas?.getContext("webgpu").getConfiguration().device;
  const device=stale?window.__retiredGpu:current;
  if(!device||!current)throw new Error("Missing WebGPU owner");
  const error=validation?new GPUValidationError("Non-allocation control"):new GPUOutOfMemoryError("Injected allocation failure");
  const event=new GPUUncapturedErrorEvent("uncapturederror",{error,cancelable:true});
  if(!stale&&!validation)window.__retiredGpu=device;
  const at=performance.now();
  const handled=!device.dispatchEvent(event);
  const disposed=performance.getEntriesByName("forge3d:display:dispose").filter(e=>e.startTime>=at).map(e=>e.detail);
  if(stale)delete window.__retiredGpu;
  return {at,handled,disposed,owner:current===device,type:error.constructor.name,trusted:event.isTrusted};
}

export async function verifyMemoryEvents({ev,wait,ui,click,state}) {
  const frame=()=>ev("performance.getEntriesByName('forge3d:display:present').at(-1)?.detail");
  const original=await state();
  const full=await frame();
  assert.ok(full.eco&&full.backend==="webgpu"&&!full.moving);
  const area=f=>f.rasterWidth*f.rasterHeight;
  const notify=(stale,validation=false)=>ev("("+notifyDevice.toString()+")("+stale+","+validation+")");
  const inspect=async(backend,prior)=>{
    await wait(async()=>{
      const f=await frame();
      return f?.backend===backend&&f.generation!==prior.generation&&f.revision>prior.revision&&
        f.eco&&!f.moving&&f.grids[0]===64&&await ev("document.querySelector('.viewport').dataset.terrainReady==='true'");
    },105000);
    const f=await frame();
    const snapshot=await state();
    for(const key of ["project","sessionId","projectSequence","selectionOrder","historyLen","dirty"])assert.deepEqual(snapshot[key],original[key],key);
    assert.deepEqual(f.camera,full.camera);
    return f;
  };
  const validation=await notify(false,true);
  await ui.record("validation",validation);
  assert.deepEqual(validation.disposed,[]);
  assert.equal(validation.handled,false);
  const results=[];
  let before=full;
  for(let i=0;i<4;i++){
    const current=await notify(false);
    await ui.record("device-oom",current);
    assert.equal(current.type,"GPUOutOfMemoryError");
    assert.ok(current.owner&&current.handled&&!current.trusted);
    assert.equal(current.disposed.length,1);
    const [retired]=current.disposed;
    assert.equal(retired.generation,before.generation);
    assert.ok(retired.disposed&&retired.backend==="webgpu");
    assert.deepEqual(retired.cleanupErrors,[]);
    const shown=await inspect(i<3?"webgpu":"compatibility",before);
    const row={before,current,shown};
    if(i<3){
      assert.ok(area(shown)>0&&area(shown)*2<=area(before));
      assert.ok(shown.memory.ledger.admitted&&shown.memory.peak<=shown.memory.deviceBudget);
      row.stale=await notify(true);
      assert.ok(!row.stale.handled&&!row.stale.owner);
      assert.deepEqual(row.stale.disposed,[]);
    }else{
      await ui.shot("gpu-exhausted");
      await click("menu.view");await click("view.retry-webgpu");
      row.retry=await inspect("webgpu",shown);
      assert.equal(area(row.retry),area(full));
      row.stale=await notify(true);
      assert.ok(!row.stale.handled&&!row.stale.owner);
      assert.deepEqual(row.stale.disposed,[]);
    }
    await ui.record("gpu-reduction",row);
    results.push(row);
    await ui.write("notification",results);
    before=shown;
  }
}
