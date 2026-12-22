/// <reference types="@webgpu/types" />

// The pin has no public accessor for its intermediate attachments. Observe
// calls on this canvas's device only during a synchronous render. Restore the
// original device methods before yielding control to the browser.
export function during<T extends object, K extends keyof T, R>(target: T, name: K,
  implementation: T[K], action: () => R): R {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value: implementation });
  try { return action(); }
  finally {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  }
}

/** The runtime replaces its shadow map on a shadow edit and its capture targets
 * after a lighting or scene edit, but destroys them only on a resize. The rest
 * wait for a garbage collection, which a steady flight may not trigger for
 * gigabytes. Work already submitted keeps a destroyed texture until it ends.
 *
 * Track only a call after which the runtime no longer binds the old textures.
 * A readback creates its own with the same labels, so labels alone won't do. */
export class ReplacedTextures {
  private live = new Map<string, GPUTexture>();

  track<R>(device: GPUDevice | undefined, prefix: string, action: () => R): R {
    if (!device) return action();
    const made: [label: string, texture: GPUTexture][] = [];
    const create = device.createTexture;
    const result = during(device, "createTexture", (descriptor: GPUTextureDescriptor) => {
      const texture = create.call(device, descriptor);
      if (descriptor.label?.startsWith(prefix)) made.push([descriptor.label, texture]);
      return texture;
    }, action);
    // A queued or refused change made nothing that it kept. Leave the old ones.
    for (const [label, texture] of made) {
      this.live.get(label)?.destroy();
      this.live.set(label, texture);
    }
    return result;
  }

  reset() { this.live.clear(); }
}
