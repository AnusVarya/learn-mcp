/** get_my_plan's result, checked before it's drawn. */
export type MyPlan = {
  plan_name: string;
  monthly_units: number;
  used_units: number;
  remaining_units: number;
  resets_on: string;
  can_upgrade: boolean;
  upgrade_url: string;
};

export function asMyPlan(value: unknown): MyPlan | null {
  const v = value as Partial<MyPlan> | null | undefined;
  return v && typeof v.plan_name === "string" && typeof v.monthly_units === "number" && typeof v.used_units === "number" && typeof v.upgrade_url === "string"
    ? (v as MyPlan)
    : null;
}
