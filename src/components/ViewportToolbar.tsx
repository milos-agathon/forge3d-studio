import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { PrimitiveShape, Tool } from "../bridge/types";
import { useSession } from "../state/session-context";
import {
  CameraIcon,
  CopyIcon,
  CursorIcon,
  FlyIcon,
  ImportIcon,
  MoveIcon,
  PlusIcon,
  RotateIcon,
  ScaleIcon,
  TrashIcon,
} from "./icons";

const TOOLS: Array<{ tool: Tool; label: string; key: string; Icon: typeof CursorIcon }> = [
  { tool: "select", label: "Select", key: "V", Icon: CursorIcon },
  { tool: "move", label: "Move", key: "G", Icon: MoveIcon },
  { tool: "rotate", label: "Rotate", key: "R", Icon: RotateIcon },
  { tool: "scale", label: "Scale", key: "S", Icon: ScaleIcon },
];

const PRIMITIVES: Array<{ shape: PrimitiveShape; label: string }> = [
  { shape: "cube", label: "Cube" },
  { shape: "sphere", label: "Sphere" },
  { shape: "plane", label: "Plane" },
];

/** Tool strip floating over the viewport: the Blender-style tool palette. */
export function ViewportToolbar({ onRender, onFitScene, children }: {
  onRender: () => void;
  onFitScene?: () => void;
  children: ReactNode;
}) {
  const {
    state,
    actions,
    tool,
    setTool,
    space,
    setSpace,
    cameraView,
    setCameraView,
    recordingCameraId,
    render,
    flyMode,
    setFlyMode,
  } = useSession();
  const [addOpen, setAddOpen] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const viewport = toolbar.current!.parentElement!;
    // The properties panel and recovery/queue strips can change the available
    // space without a window resize. Keep the active tool directly reachable.
    const measure = () => setCompact(viewport.clientWidth < 510 || viewport.clientHeight < 420);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!addOpen) return;
    const close = (event: MouseEvent) => {
      if (!addRef.current?.contains(event.target as Node)) setAddOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setAddOpen(false);
        addRef.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
    };
  }, [addOpen]);

  const mode = state?.project.viewport.mode ?? "solid";
  const selection = state?.project.selection ?? [];
  const hasSelection = selection.length > 0;
  const canChooseSpace = hasSelection && tool !== "select";

  return (
    <>
    {!compact && children}
    <div ref={toolbar} className="viewport-toolbar">
      <div className="toolbar-group" role="group" aria-label="Transform tool">
        {TOOLS.map(({ tool: value, label, key, Icon }) => (
          <button
            data-agent-id={`tool.${value}`}
            key={value}
            type="button"
            className={`tool-button ${tool === value ? "is-active" : ""}`}
            title={`${label} (${key})`}
            aria-pressed={tool === value}
            onClick={() => setTool(value)}
          >
            <Icon size={15} />
          </button>
        ))}
      </div>

      {compact && <button type="button" className="tool-button tool-button--wide"
        data-agent-id="toolbar.more" aria-label="More viewport and camera controls"
        popoverTarget="viewport-overflow">More…</button>}
      <div className="viewport-overflow" id="viewport-overflow" popover={compact ? "auto" : undefined}
        onToggle={event => {
          if (!event.currentTarget.matches(":popover-open")) setAddOpen(false);
        }}>
      {compact && children}
      <span className="toolbar-divider" />

      <div className="toolbar-segment" role="group" aria-label="Gizmo orientation">
        <button
          data-agent-id="axes.world"
          type="button"
          className={`segment-button ${space === "world" ? "is-active" : ""}`}
          disabled={!canChooseSpace}
          onClick={() => setSpace("world")}
          title="World-aligned axes"
        >
          Global
        </button>
        <button
          data-agent-id="axes.object"
          type="button"
          className={`segment-button ${space === "local" ? "is-active" : ""}`}
          disabled={!canChooseSpace}
          onClick={() => setSpace("local")}
          title="Object-aligned axes"
        >
          Local
        </button>
      </div>

      <span className="toolbar-divider" />

      {onFitScene && (
        <button data-agent-id="viewport.fit" type="button" className="tool-button tool-button--wide" disabled={cameraView || flyMode || !!recordingCameraId}
          onClick={onFitScene}>Fit scene</button>
      )}

      <div className="toolbar-group">
        <div className="add-menu" ref={addRef}>
          <button
            data-agent-id="viewport.add"
            type="button"
            className={`tool-button tool-button--wide ${addOpen ? "is-active" : ""}`}
            onClick={() => setAddOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={addOpen}
            title="Add object (Shift+A opens this menu)"
          >
            <PlusIcon size={15} />
            <span>Add</span>
          </button>
          {addOpen && (
            <div className="add-menu__dropdown" role="menu">
              {PRIMITIVES.map(({ shape, label }) => (
                <button
                  data-agent-id={`viewport.add.${shape}`}
                  key={shape}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAddOpen(false);
                    void actions.addPrimitive(shape);
                  }}
                >
                  {label}
                </button>
              ))}
              <div className="menu__separator" />
              <button
                data-agent-id="viewport.terrain"
                type="button"
                role="menuitem"
                title="Add the scene terrain from a GeoTIFF DEM — or replace the DEM if one exists"
                onClick={() => {
                  setAddOpen(false);
                  void actions.importTerrainDem();
                }}
              >
                DEM terrain (GeoTIFF)…
              </button>
              <button
                data-agent-id="viewport.gltf"
                type="button"
                role="menuitem"
                title="Import a .gltf or .glb file"
                onClick={() => {
                  setAddOpen(false);
                  void actions.importMesh();
                }}
              >
                <ImportIcon size={14} /> Import glTF/GLB…
              </button>
            </div>
          )}
        </div>

        <button
          data-agent-id="viewport.duplicate"
          type="button"
          className="tool-button"
          disabled={!hasSelection}
          title="Duplicate (Shift+D)"
          onClick={() => void actions.duplicateSelection()}
        >
          <CopyIcon size={15} />
        </button>
        <button
          data-agent-id="viewport.delete"
          type="button"
          className="tool-button"
          disabled={!hasSelection}
          title="Delete (X or Del)"
          onClick={() => void actions.deleteSelection()}
        >
          <TrashIcon size={15} />
        </button>
      </div>

      <span className="toolbar-divider" />

      <div className="toolbar-segment" role="group" aria-label="Viewport mode">
        <button
          data-agent-id="mode.solid"
          type="button"
          className={`segment-button ${mode === "solid" ? "is-active" : ""}`}
          title="Solid mode — fast editing"
          onClick={() => void actions.setViewportMode("solid")}
        >
          Solid
        </button>
        <button
          data-agent-id="mode.material"
          type="button"
          className={`segment-button ${mode === "material" ? "is-active" : ""}`}
          title="Material preview — studio HDRI, the project's shadows, free orbit"
          onClick={() => void actions.setViewportMode("material")}
        >
          Material
        </button>
        <button
          data-agent-id="mode.rendered"
          type="button"
          className={`segment-button ${mode === "rendered" ? "is-active" : ""}`}
          title="Rendered mode — Forge3D PBR terrain pipeline"
          onClick={() => void actions.setViewportMode("rendered")}
        >
          Rendered
        </button>
      </div>

      {mode === "rendered" && (
        <button
          data-agent-id="viewport.render"
          type="button"
          className="tool-button tool-button--wide"
          disabled={render.busy}
          title="Render the current view again at the chosen size"
          onClick={onRender}
        >
          {render.busy ? "Rendering…" : "Re-render"}
        </button>
      )}

      <span className="toolbar-divider" />

      <button
        data-agent-id="viewport.camera"
        type="button"
        className={`tool-button ${cameraView ? "is-active" : ""}`}
        title="Camera view — look through the active camera (0)"
        aria-pressed={cameraView}
        onClick={() => setCameraView(!cameraView)}
      >
        <CameraIcon size={15} />
      </button>

      <span className="toolbar-divider" />

      <button
        data-agent-id="viewport.fly"
        type="button"
        className={`tool-button ${flyMode ? "is-active" : ""}`}
        title="Fly camera — W A S D to move, Q E for down and up, drag to look"
        aria-pressed={flyMode}
        onClick={() => setFlyMode(!flyMode)}
      >
        <FlyIcon size={15} />
      </button>
      </div>
    </div>
    </>
  );
}
