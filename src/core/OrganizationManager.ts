import { randomUUID } from "node:crypto";
import type { BlockDefinition, Entity, GroupRecord, OrganizationState } from "./types.js";
import { fastClone } from "../utils/common.js";

export interface BlockDefinitionWithTemplates extends BlockDefinition {
  entityTemplates?: Entity[];
}

export class OrganizationManager {
  private readonly blocks = new Map<string, BlockDefinitionWithTemplates>();
  private readonly groups = new Map<string, GroupRecord>();

  exportState(): OrganizationState {
    return {
      blocks: this.blocks.size === 0 ? [] : Array.from(this.blocks.values(), fastClone),
      groups: this.groups.size === 0 ? [] : Array.from(this.groups.values(), fastClone),
    };
  }

  restoreState(state: OrganizationState): void {
    this.blocks.clear();
    this.groups.clear();
    for (const b of state.blocks) this.blocks.set(b.name, fastClone(b as BlockDefinitionWithTemplates));
    for (const g of state.groups) this.groups.set(g.id, fastClone(g));
  }

  createBlock(definition: BlockDefinitionWithTemplates): BlockDefinitionWithTemplates {
    const existing = this.blocks.get(definition.name);
    const next = fastClone({
      ...definition,
      attributes: definition.attributes !== undefined ? definition.attributes : existing?.attributes,
    });
    this.blocks.set(next.name, next);
    return fastClone(next);
  }

  updateBlock(
    blockName: string,
    patch: Partial<Pick<BlockDefinitionWithTemplates, "entities" | "entityTemplates" | "basePoint" | "attributes">>,
  ): BlockDefinitionWithTemplates {
    const existing = this.blocks.get(blockName);
    if (!existing) throw new Error(`Block not found: ${blockName}`);
    const next = fastClone({
      ...existing,
      ...(patch.entities !== undefined ? { entities: patch.entities } : {}),
      ...(patch.entityTemplates !== undefined ? { entityTemplates: patch.entityTemplates } : {}),
      ...(patch.basePoint !== undefined ? { basePoint: patch.basePoint } : {}),
      ...(patch.attributes !== undefined ? { attributes: patch.attributes } : {}),
    });
    this.blocks.set(blockName, next);
    return fastClone(next);
  }

  listBlocks = (): BlockDefinitionWithTemplates[] => Array.from(this.blocks.values(), fastClone);
  getBlock = (name: string): BlockDefinitionWithTemplates | undefined => {
    const b = this.blocks.get(name);
    return b ? fastClone(b) : undefined;
  };

  defineAttribute(
    blockName: string,
    tag: string,
    prompt: string,
    defaultValue: string,
  ): BlockDefinitionWithTemplates {
    const block = this.blocks.get(blockName);
    if (!block) throw new Error(`Block not found: ${blockName}`);
    const next = fastClone(block);
    const attrs = [...(next.attributes ?? [])];
    const idx = attrs.findIndex((a) => a.tag === tag);
    const entry = { tag, prompt, defaultValue };
    if (idx >= 0) attrs[idx] = entry;
    else attrs.push(entry);
    next.attributes = attrs;
    this.blocks.set(blockName, next);
    return fastClone(next);
  }

  createGroup(entityIds: string[], name?: string): GroupRecord {
    const group: GroupRecord = { id: randomUUID(), name, entityIds: [...entityIds] };
    this.groups.set(group.id, group);
    return fastClone(group);
  }

  removeGroup = (groupId: string): boolean => this.groups.delete(groupId);
  getGroup = (groupId: string): GroupRecord | undefined => {
    const g = this.groups.get(groupId);
    return g ? fastClone(g) : undefined;
  };

  removeEntityFromGroups(entityId: string): void {
    for (const group of this.groups.values()) {
      if (group.entityIds.includes(entityId)) {
        group.entityIds = group.entityIds.filter((id) => id !== entityId);
      }
    }
  }

  pruneGroupEntities(groupId: string, existingIds: ReadonlySet<string>): GroupRecord | undefined {
    const group = this.groups.get(groupId);
    if (!group) return undefined;
    group.entityIds = group.entityIds.filter((id) => existingIds.has(id));
    return fastClone(group);
  }
}
