import type { ConstraintRecord, ParameterRecord, ParametricState } from "./types.js";
import { fastClone } from "../utils/common.js";

export class ParametricEngine {
  private readonly parameters = new Map<string, ParameterRecord>();
  private readonly constraints = new Map<string, ConstraintRecord>();

  exportState(): ParametricState {
    return {
      parameters: this.parameters.size === 0 ? [] : Array.from(this.parameters.values(), fastClone),
      constraints: this.constraints.size === 0 ? [] : Array.from(this.constraints.values(), fastClone),
    };
  }

  restoreState(state: ParametricState): void {
    this.parameters.clear();
    this.constraints.clear();
    for (const p of state.parameters) this.parameters.set(p.name, fastClone(p));
    for (const c of state.constraints) this.constraints.set(c.id, fastClone(c));
  }

  setParameter(
    name: string,
    value: number | string | boolean,
    unit?: string,
    expression?: string,
  ): ParameterRecord {
    const next: ParameterRecord = { name, value, unit, expression, updatedAt: new Date().toISOString() };
    this.parameters.set(name, next);
    return fastClone(next);
  }

  getParameter = (name: string): ParameterRecord | undefined => {
    const p = this.parameters.get(name);
    return p ? fastClone(p) : undefined;
  };
  listParameters = (): ParameterRecord[] => Array.from(this.parameters.values(), fastClone);
  deleteParameter = (name: string): boolean => this.parameters.delete(name);

  addConstraint(record: ConstraintRecord): ConstraintRecord {
    this.constraints.set(record.id, fastClone(record));
    return fastClone(record);
  }

  getConstraint = (id: string): ConstraintRecord | undefined => {
    const c = this.constraints.get(id);
    return c ? fastClone(c) : undefined;
  };

  updateConstraint(record: ConstraintRecord): ConstraintRecord {
    this.constraints.set(record.id, fastClone(record));
    return fastClone(record);
  }

  deleteConstraint = (id: string): boolean => this.constraints.delete(id);
  listConstraints = (): ConstraintRecord[] => Array.from(this.constraints.values(), fastClone);
}
