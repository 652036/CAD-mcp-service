import { randomUUID } from "node:crypto";
import type {
  BlockDefinition,
  Entity,
  GroupRecord,
  OrganizationState,
} from "./types.js";

export interface BlockDefinitionWithTemplates extends BlockDefinition {
  entityTemplates?: Entity[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class OrganizationManager {
  private readonly blocks = new Map<string, BlockDefinitionWithTemplates>();
  private readonly groups = new Map<string, GroupRecord>();

  exportState(): OrganizationState {
    return {
      blocks: Array.from(this.blocks.values()).map(clone),
      groups: Array.from(this.groups.values()).map(clone),
    };
  }

  restoreState(state: OrganizationState): void {
    this.blocks.clear();
    this.groups.clear();
    for (const block of state.blocks) {
      this.blocks.set(block.name, clone(block as BlockDefinitionWithTemplates));
    }
    for (const group of state.groups) {
      this.groups.set(group.id, clone(group));
    }
  }

  createBlock(
    definition: BlockDefinitionWithTemplates,
  ): BlockDefinitionWithTemplates {
    const existing = this.blocks.get(definition.name);
    const next: BlockDefinitionWithTemplates = clone({
      ...definition,
      attributes:
        definition.attributes !== undefined
          ? definition.attributes
          : existing?.attributes,
    });
    this.blocks.set(next.name, next);
    return clone(next);
  }

  updateBlock(
    blockName: string,
    patch: {
      entities?: string[];
      entityTemplates?: Entity[];
      basePoint?: { x: number; y: number; z?: number };
      attributes?: Array<{ tag: string; prompt: string; defaultValue: string }>;
    },
  ): BlockDefinitionWithTemplates {
    const existing = this.blocks.get(blockName);
    if (!existing) {
      throw new Error(`Block not found: ${blockName}`);
    }
    const next: BlockDefinitionWithTemplates = clone({
      ...existing,
      entities: patch.entities !== undefined ? patch.entities : existing.entities,
      entityTemplates:
        patch.entityTemplates !== undefined
          ? patch.entityTemplates
          : existing.entityTemplates,
      basePoint:
        patch.basePoint !== undefined ? patch.basePoint : existing.basePoint,
      attributes:
        patch.attributes !== undefined ? patch.attributes : existing.attributes,
    });
    this.blocks.set(blockName, next);
    return clone(next);
  }

  listBlocks(): BlockDefinitionWithTemplates[] {
    return Array.from(this.blocks.values()).map(clone);
  }

  getBlock(name: string): BlockDefinitionWithTemplates | undefined {
    const block = this.blocks.get(name);
    return block ? clone(block) : undefined;
  }

  defineAttribute(
    blockName: string,
    tag: string,
    prompt: string,
    defaultValue: string,
  ): BlockDefinitionWithTemplates {
    const block = this.blocks.get(blockName);
    if (!block) {
      throw new Error(`Block not found: ${blockName}`);
    }
    const next = clone(block);
    const attrs = [...(next.attributes ?? [])];
    const existingIndex = attrs.findIndex((attr) => attr.tag === tag);
    const entry = { tag, prompt, defaultValue };
    if (existingIndex >= 0) {
      attrs[existingIndex] = entry;
    } else {
      attrs.push(entry);
    }
    next.attributes = attrs;
    this.blocks.set(blockName, next);
    return clone(next);
  }

  createGroup(entityIds: string[], name?: string): GroupRecord {
    const group: GroupRecord = {
      id: randomUUID(),
      name,
      entityIds: [...entityIds],
    };
    this.groups.set(group.id, group);
    return clone(group);
  }

  removeGroup(groupId: string): boolean {
    return this.groups.delete(groupId);
  }

  getGroup(groupId: string): GroupRecord | undefined {
    const group = this.groups.get(groupId);
    return group ? clone(group) : undefined;
  }

  removeEntityFromGroups(entityId: string): void {
    for (const group of this.groups.values()) {
      if (group.entityIds.includes(entityId)) {
        group.entityIds = group.entityIds.filter((id) => id !== entityId);
      }
    }
  }

  pruneGroupEntities(groupId: string, existingIds: ReadonlySet<string>): GroupRecord | undefined {
    const group = this.groups.get(groupId);
    if (!group) {
      return undefined;
    }
    group.entityIds = group.entityIds.filter((id) => existingIds.has(id));
    return clone(group);
  }
}
