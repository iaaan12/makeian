import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { BlueprintModule } from "../../../src/domain/blueprint";

export type ScenarioNodeData = {
  module: BlueprintModule;
  title: string;
  appName: string;
};

export type ScenarioFlowNode = Node<ScenarioNodeData, "scenario">;

export function ScenarioNode({ data, selected }: NodeProps<ScenarioFlowNode>) {
  const { module } = data;
  return (
    <div
      className={`scenario-node ${selected ? "is-selected" : ""} ${module.enabled ? "" : "is-disabled"}`}
      data-app-id={module.app}
      data-module-id={module.module}
    >
      {module.kind !== "trigger" && <Handle type="target" position={Position.Left} />}
      <div className="scenario-node-number">{module.number}</div>
      <div className="scenario-node-copy">
        <strong>{data.title}</strong>
        <span>{data.appName} · {module.kind}</span>
      </div>
      {!module.enabled && <span className="scenario-node-badge">Off</span>}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
