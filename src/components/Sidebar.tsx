import { useRef, useState } from "react";

import { useSession } from "../state/session-context";
import { Timeline } from "./Timeline";
import {
  CloudIcon,
  CubeIcon,
  KeyframeIcon,
  MapIcon,
  MountainIcon,
  SlidersIcon,
  SunIcon,
} from "./icons";
import {
  AtmosphereSection,
  EnvironmentSettings,
  LightRig,
  MapSection,
  ObjectProperties,
  ProjectFacts,
  RenderSettingsEditor,
  SkySection,
} from "./Inspector";

/**
 * The properties sidebar: one tab per area of the project, each a stack of
 * collapsible sections — the Blender pattern the app borrows elsewhere (N to
 * hide, tools on G/R/S, numpad 0 for the camera).
 *
 * Tabs rather than one long scroll: the render output, the sun and the selected
 * object are different questions, and a 1000px scroll mixes them.
 */

export type PropsTab =
  | "render"
  | "scene"
  | "light"
  | "atmosphere"
  | "map"
  | "object"
  | "animation";

export const TABS: {
  id: PropsTab;
  label: string;
  Icon: typeof SlidersIcon;
  title: string;
}[] = [
  {
    id: "render",
    label: "Render",
    Icon: SlidersIcon,
    title: "Render: output size, exposure, shadows, quality and still extras",
  },
  {
    id: "scene",
    label: "Scene",
    Icon: MountainIcon,
    title: "Scene: project and scene facts, and the asset list",
  },
  {
    id: "light",
    label: "Light",
    Icon: SunIcon,
    title: "Lighting: the sun, solar placement and the environment",
  },
  {
    id: "atmosphere",
    label: "Atmos",
    Icon: CloudIcon,
    title: "Atmosphere: the weather on the terrain — fog and water",
  },
  {
    id: "map",
    label: "Map",
    Icon: MapIcon,
    title:
      "Map: the terrain's cartography — vertical relief, elevation colormap, legend and draped imagery",
  },
  {
    id: "object",
    label: "Object",
    Icon: CubeIcon,
    title: "Object: the selected object's transform, material and settings",
  },
  {
    id: "animation",
    label: "Anim",
    Icon: KeyframeIcon,
    title: "Animation: the timeline, keyframes, camera-path recording and export",
  },
];

export function SettingsSidebar({ shown, select }: { shown: PropsTab; select(tab: PropsTab): void }) {
  const { state } = useSession();
  const active = TABS.find(entry => entry.id === shown)!;
  const [helpTab, setHelpTab] = useState<PropsTab | null>(null);
  const help = helpTab === shown;
  const rail = useRef<HTMLDivElement>(null);
  return (
    <div className="props">
      <div
        className="props__rail"
        role="tablist"
        ref={rail}
        aria-orientation="horizontal"
        aria-label="Properties"
        onKeyDown={event => {
          const index = TABS.indexOf(active);
          const next = event.key === "Home" ? 0 : event.key === "End" ? 6 :
            event.key === "ArrowLeft" ? (index + 6) % 7 : event.key === "ArrowRight" ? (index + 1) % 7 : -1;
          if (next < 0) return;
          event.preventDefault();
          select(TABS[next].id);
          rail.current?.querySelectorAll("button")[next]?.focus();
        }}
      >
        {TABS.map(({ id, label, title }, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={"props-tab-"+id}
            data-agent-id={"tab-"+id}
            tabIndex={shown === id ? 0 : -1}
            aria-controls="props-panel"
            aria-keyshortcuts={"Alt+"+(index+1)}
            aria-selected={shown === id}
            aria-label={label}
            title={title+" · Alt+"+(index+1)}
            className={`props__tab${shown === id ? " is-active" : ""}`}
            onClick={() => select(id)}
          >
            <span aria-hidden="true">{index+1}</span>{label}
          </button>
        ))}
      </div>

      <div data-agent-id={"panel." + shown} className="props__panel" id="props-panel" role="tabpanel" aria-labelledby={"props-tab-"+shown}>
        <header className="props__header">
          <h2>{active.label}</h2>
          <button type="button" className="text-button props__help" data-agent-id={"help." + shown}
            aria-label={"Help for " + active.label} aria-controls="panel-help" aria-describedby="panel-help"
            aria-expanded={help} onClick={() => setHelpTab(help ? null : shown)}
            onKeyDown={event => {
              if (help && event.key === "Escape") { event.preventDefault(); setHelpTab(null); }
            }}>
            Help
          </button>
          <span>{state ? `rev ${state.revision}` : "no project"}</span>
        </header>
        <div className={"inspector-body" + (help ? " inspector-body--help" : "")} key={shown}>
          <p id="panel-help" className="hint hint--boxed" hidden={!help}>
            {active.title} · Alt+{TABS.indexOf(active) + 1}. Use Tab to move between controls.
            Enter commits a number or name. Escape cancels the edit. Help also shows this tab’s parameter hints.
          </p>
          {!state ? (
            <p className="hint props__note">
              Open or create a project to edit its properties.
            </p>
          ) : (
            <>
              {shown === "render" && <RenderSettingsEditor />}
              {shown === "scene" && <ProjectFacts />}
              {shown === "light" && (
                <>
                  <LightRig />
                  <SkySection />
                  <EnvironmentSettings />
                </>
              )}
              {shown === "atmosphere" && <AtmosphereSection />}
              {shown === "map" && <MapSection />}
              {shown === "object" && <ObjectProperties />}
              {shown === "animation" && <Timeline />}
            </>
          )}
          {shown === "object" && (
            <p className="hint props__note">
              Press <kbd>N</kbd> to hide this sidebar.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
