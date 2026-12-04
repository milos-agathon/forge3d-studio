import { useSession } from "../state/session-context";
import { DEFAULT_POLYGON_COLOUR, vectorLayers } from "../state/cartography";
import { footprintLabel, reliefPercent } from "../state/groundScale";
import { useGroundScale } from "../state/groundScaleStore";
import type { CartographyLayer } from "../bridge/types";
import { ChoiceField, NumberField, Section, TextField, Toggle } from "./fields";

/**
 * The selected layer's properties.
 *
 * One panel for the whole stack: the layer the author picked decides what is
 * editable, and the common controls (the name, the eye) are on every layer.
 */
export function CartographyProperties() {
  const { state, actions, selectedLayerId } = useSession();
  const layers = state?.project.cartography ?? [];
  const layer = layers.find((entry) => entry.id === selectedLayerId) ?? null;

  if (!layer) {
    // No layer picked: the stack itself is the list to pick from, so the
    // properties panel works in the scene workspace too (where the layer
    // panel is not on screen).
    return (
      <Section agentId="properties.layers.section" title="Map layers" id="cartography-list">
        <div className="readout readout--compact">
          <dt>Layers</dt>
          <dd>{layers.length}</dd>
        </div>
        {layers.length === 0 && (
          <p className="hint">
            This map has no layers yet. Add one in the Cartography workspace.
          </p>
        )}
        <div className="inline-actions">
          {[...layers].reverse().map((entry) => (
            <button
              data-agent-id={`properties.layer.${entry.id}`}
              key={entry.id}
              type="button"
              className="button button--small"
              onClick={() => actions.selectCartographyLayer(entry.id)}
            >
              {entry.name}
            </button>
          ))}
        </div>
        <p className="hint">
          A map is a stack of layers: the terrain&apos;s relief at the bottom,
          the elevation ramp and the imagery over it, the vector layers and
          their labels, and the plate at the front.
        </p>
      </Section>
    );
  }

  const polygonColour = layer.colour ?? DEFAULT_POLYGON_COLOUR;
  const update = (patch: Partial<CartographyLayer>) =>
    void actions.updateCartographyLayer({ ...layer, ...patch });

  const asset = layer.asset
    ? state?.project.assets.find((entry) => entry.id === layer.asset)
    : undefined;

  return (
    <>
      <Section agentId={`layer.${layer.id}.properties.section`} title={layer.name} id={`cartography-${layer.type}`}>
        <TextField
          agentId={`layer.${layer.id}.properties.name`}
          label="Name"
          value={layer.name}
          onCommit={(name) => update({ name })}
        />
        <Toggle
          agentId={`layer.${layer.id}.properties.visible`}
          label="Visible"
          checked={layer.visible}
          onChange={(visible) => update({ visible })}
        />
        {asset && (
          <div className="readout readout--compact">
            <dt>File</dt>
            <dd>{asset.name}</dd>
          </div>
        )}
        {layer.type === "polygon" && (
          <>
            <div className="pair">
              {(["R", "G", "B"] as const).map((channel, index) => (
                <NumberField
                  agentId={`layer.${layer.id}.properties.color.${channel}`}
                  key={channel}
                  label={channel}
                  value={polygonColour[index]}
                  step={0.05}
                  min={0}
                  max={1}
                  onCommit={(value) => {
                    const colour: typeof polygonColour = [...polygonColour];
                    colour[index] = value;
                    update({ colour });
                  }}
                />
              ))}
            </div>
            <NumberField
              agentId={`layer.${layer.id}.properties.opacity`}
              label="Opacity"
              value={polygonColour[3]}
              step={0.05}
              min={0}
              max={1}
              onCommit={(value) => {
                const colour: typeof polygonColour = [...polygonColour];
                colour[3] = value;
                update({ colour });
              }}
            />
          </>
        )}
        {layer.type === "buildings" && (
          <p className="hint">
            Rendered by the engine inside the MapScene still: the footprints
            keep their real-world heights on the DEM. The Solid viewport cannot
            draw them, so this layer is Rendered only.
          </p>
        )}
        {layer.type === "vector" && (
          <>
            <TextField
              agentId={`layer.${layer.id}.properties.legend-of`}
              label="Legend of (attribute)"
              value={layer.legendField ?? ""}
              onCommit={(legendField) =>
                update({ legendField: legendField.trim() || undefined })
              }
            />
            <p className="hint">
              One swatch per class on the plate, and the lines take the same
              colours. Empty = one colour for the whole layer.
            </p>
            <NumberField
              agentId={`layer.${layer.id}.properties.width`}
              label="Width (px)"
              value={layer.widthPx ?? 2}
              step={1}
              min={1}
              max={20}
              onCommit={(widthPx) => update({ widthPx })}
            />
            <div className="pair">
              {(["R", "G", "B"] as const).map((channel, index) => (
                <NumberField
                  agentId={`layer.${layer.id}.properties.color.${channel}`}
                  key={channel}
                  label={channel}
                  value={layer.colour?.[index] ?? 0}
                  step={0.05}
                  min={0}
                  max={1}
                  onCommit={(value) => {
                    const colour = [...(layer.colour ?? [0.9, 0.29, 0.1, 1])] as [
                      number,
                      number,
                      number,
                      number,
                    ];
                    colour[index] = value;
                    update({ colour });
                  }}
                />
              ))}
            </div>
          </>
        )}
        {layer.type === "labels" && (
          <>
            <ChoiceField
              agentId={`layer.${layer.id}.properties.names-the-features-of`}
              label="Names the features of"
              value={layer.source ?? ""}
              options={[
                ...vectorLayers(state?.project).map((entry) => ({
                  value: entry.id,
                  label: entry.name,
                })),
              ]}
              onChange={(source) => update({ source })}
              requiredHint
              hint={
                vectorLayers(state?.project).length === 0
                  ? "Add a vector layer first: the labels name its features."
                  : undefined
              }
            />
            <TextField
              agentId={`layer.${layer.id}.properties.label-field`}
              label="Label field"
              value={layer.field ?? ""}
              onCommit={(field) => update({ field })}
            />
            <NumberField
              agentId={`layer.${layer.id}.properties.label-size`}
              label="Label size (px)"
              value={layer.sizePx ?? 14}
              step={1}
              min={8}
              max={48}
              onCommit={(sizePx) => update({ sizePx })}
            />
            <div className="pair">
              {(["R", "G", "B"] as const).map((channel, index) => (
                <NumberField
                  agentId={`layer.${layer.id}.properties.color.${channel}`}
                  key={channel}
                  label={channel}
                  value={layer.colour?.[index] ?? 0}
                  step={0.05}
                  min={0}
                  max={1}
                  onCommit={(value) => {
                    const colour = [...(layer.colour ?? [0.08, 0.08, 0.1, 1])] as [
                      number,
                      number,
                      number,
                      number,
                    ];
                    colour[index] = value;
                    update({ colour });
                  }}
                />
              ))}
            </div>
            <p className="hint">
              The attribute that names a feature (`name`, `name.en`, ...). The
              engine's own label plan places them and its text compositor draws
              them, so a name outside the packaged atlas is rejected rather
              than drawn blank.
            </p>
          </>
        )}
        {layer.type === "graticule" && (
          <>
            <NumberField
              agentId={`layer.${layer.id}.properties.interval`}
              label="Interval (degrees)"
              value={layer.intervalDeg ?? 1}
              step={0.05}
              min={0.05}
              max={30}
              onCommit={(intervalDeg) => update({ intervalDeg })}
            />
            <NumberField
              agentId={`layer.${layer.id}.properties.width`}
              label="Width (px)"
              value={layer.widthPx ?? 1}
              step={1}
              min={1}
              max={20}
              onCommit={(widthPx) => update({ widthPx })}
            />
            <div className="pair">
              {(["R", "G", "B"] as const).map((channel, index) => (
                <NumberField
                  agentId={`layer.${layer.id}.properties.color.${channel}`}
                  key={channel}
                  label={channel}
                  value={layer.colour?.[index] ?? 0}
                  step={0.05}
                  min={0}
                  max={1}
                  onCommit={(value) => {
                    const colour = [...(layer.colour ?? [0.1, 0.1, 0.12, 0.75])] as [
                      number,
                      number,
                      number,
                      number,
                    ];
                    colour[index] = value;
                    update({ colour });
                  }}
                />
              ))}
            </div>
            <Toggle
              agentId={`layer.${layer.id}.properties.coordinate-annotations`}
              label="Coordinate annotations"
              checked={layer.labels ?? true}
              onChange={(labels) => update({ labels })}
            />
            <p className="hint">
              The engine generates the grid of meridians and parallels for the
              map&apos;s own bounds, and the engine&apos;s label plan places the
              coordinate annotations where each line leaves the frame.
            </p>
          </>
        )}
        {layer.type === "imagery" && (
          <>
            <NumberField
              agentId={`layer.${layer.id}.properties.opacity`}
              label="Opacity"
              value={layer.opacity ?? 0.82}
              step={0.02}
              min={0}
              max={1}
              onCommit={(opacity) => update({ opacity })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.keep-the-source-colours`}
              label="Keep the source colours"
              checked={layer.preserveColors ?? false}
              onChange={(preserveColors) => update({ preserveColors })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.despeckle`}
              label="Despeckle"
              checked={layer.despeckle ?? false}
              onChange={(despeckle) => update({ despeckle })}
            />
          </>
        )}
        {layer.type === "elevationRamp" && (
          <>
            <ChoiceField
              agentId={`layer.${layer.id}.properties.colormap`}
              label="Colormap"
              value={layer.colormap ?? "viridis"}
              options={[
                { value: "viridis", label: "Viridis" },
                { value: "magma", label: "Magma" },
                { value: "vik", label: "Vik" },
              ]}
              onChange={(colormap) => update({ colormap })}
            />
            <NumberField
              agentId={`layer.${layer.id}.properties.strength`}
              label="Strength"
              value={layer.strength ?? 1}
              step={0.05}
              min={0}
              max={1}
              onCommit={(strength) => update({ strength })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.elevation-legend`}
              label="Elevation legend"
              checked={layer.legend ?? false}
              onChange={(legend) => update({ legend })}
            />
          </>
        )}
        {layer.type === "plate" && (
          <>
            <TextField
              agentId={`layer.${layer.id}.properties.title`}
              label="Title"
              value={layer.title ?? ""}
              onCommit={(title) => update({ title })}
            />
            <TextField
              agentId={`layer.${layer.id}.properties.caption`}
              label="Caption"
              value={layer.caption ?? ""}
              onCommit={(caption) => update({ caption })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.north-arrow`}
              label="North arrow"
              checked={layer.northArrow ?? true}
              onChange={(northArrow) => update({ northArrow })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.scale-bar`}
              label="Scale bar"
              checked={layer.scaleBar ?? true}
              onChange={(scaleBar) => update({ scaleBar })}
            />
            <Toggle
              agentId={`layer.${layer.id}.properties.legend`}
              label="Legend"
              checked={layer.legend ?? true}
              onChange={(legend) => update({ legend })}
            />
          </>
        )}
        {layer.type === "relief" && <ReliefFacts />}
        <div className="inline-actions">
          <button
            data-agent-id={`layer.${layer.id}.remove`}
            type="button"
            className="button button--small button--danger"
            onClick={() => void actions.removeCartographyLayer(layer.id)}
          >
            Remove this layer
          </button>
        </div>
      </Section>
    </>
  );
}

/** The terrain's own facts: what the relief layer is made of. */
function ReliefFacts() {
  const { state, actions } = useSession();
  const terrainObject = state?.project.scene.objects.find(
    (entry) => entry.kind.type === "terrain",
  );
  const terrain =
    terrainObject && terrainObject.kind.type === "terrain" ? terrainObject.kind : null;
  const demPath = terrain
    ? (state?.project.assets.find((asset) => asset.id === terrain.asset)?.path ?? null)
    : null;
  const groundScale = useGroundScale(demPath);
  if (!terrainObject || !terrain) return null;
  // worldSpanXz is in the DEM's own CRS unit; Footprint and Relief need
  // ground metres, so both go through the sampled ground scale.
  const relief = reliefPercent(terrain.elevationRange, terrain.worldSpanXz, groundScale);
  const footprint = footprintLabel(
    terrain.worldSpanXz,
    groundScale,
    (metres) => `${(metres / 1000).toFixed(1)} km`,
    {
      unknown: terrain.dimensions
        ? `${terrain.dimensions[0]} × ${terrain.dimensions[1]} px (ground scale unknown)`
        : "ground scale unknown",
      pending: "—",
    },
  );
  return (
    <>
      <div className="readout readout--compact">
        <dt>Elevation</dt>
        <dd>
          {terrain.elevationRange === null
            ? "—"
            : `${terrain.elevationRange[0].toFixed(0)}–${terrain.elevationRange[1].toFixed(0)} m`}
        </dd>
        <dt>Footprint</dt>
        <dd>{footprint ?? "—"}</dd>
        <dt>Relief</dt>
        <dd>{relief === null ? "—" : `${relief.toFixed(1)}% of the footprint`}</dd>
      </div>
      <NumberField
        agentId="relief.vertical-scale"
        label="Vertical scale"
        value={terrain.zScale}
        step={0.1}
        min={0.1}
        max={50}
        onCommit={(zScale) =>
          void actions.apply({ type: "setTerrainZScale", id: terrainObject.id, zScale })
        }
      />
      <div className="inline-actions">
        <button
          data-agent-id="relief.fit"
          type="button"
          className="button button--small"
          onClick={() =>
            void actions.apply({ type: "fitTerrainRelief", id: terrainObject.id })
          }
        >
          Fit the DEM&apos;s relief
        </button>
        <button
          data-agent-id="relief.style"
          type="button"
          className="button button--small button--primary"
          onClick={() => void actions.applyMapLook()}
        >
          Map look
        </button>
      </div>
    </>
  );
}
