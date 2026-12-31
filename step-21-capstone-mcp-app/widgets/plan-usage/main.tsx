import { formatCount } from "../shared/format";
import { KpiCard } from "../shared/kpi-card";
import { mountWidget } from "../shared/mount";
import { Notice } from "../shared/panel";
import { resultText, useToolResult } from "../shared/use-tool-result";
import { asMyPlan } from "./data";

// PlanUsage: the company's plan and this month's usage. It takes no payment
// details and starts no checkout; upgrading happens on a page outside the chat.

function PlanUsage() {
  const { app, error, result, cancelled } = useToolResult("PlanUsage");
  if (error) return <Notice tone="error">This card couldn't connect to the chat.</Notice>;
  if (cancelled) return <Notice>The request was cancelled.</Notice>;
  if (!result) return <Notice>Loading your plan…</Notice>;
  const plan = result.isError ? null : asMyPlan(result.structuredContent);
  if (!plan) return <Notice tone="error">{resultText(result) || "The plan couldn't be shown."}</Notice>;

  const full = plan.used_units >= plan.monthly_units;
  return (
    <div className="widget">
      <KpiCard
        title={`${plan.plan_name} plan`}
        showTitle
        data={{
          value: `${formatCount(plan.used_units)} of ${formatCount(plan.monthly_units)} units`,
          detail: `${formatCount(plan.remaining_units)} left. Starts again on ${plan.resets_on}.`,
        }}
      />
      <progress aria-label="Units used this month" max={plan.monthly_units} value={Math.min(plan.used_units, plan.monthly_units)} />
      {full && <p className="error">This month's units are used up.</p>}
      <p className="muted">
        {plan.can_upgrade ? "To upgrade, open " : "An admin can upgrade at "}
        {plan.upgrade_url}
      </p>
      {plan.can_upgrade && app?.getHostCapabilities()?.openLinks && (
        <button type="button" onClick={() => void app.openLink({ url: plan.upgrade_url })}>
          Open billing page in browser
        </button>
      )}
    </div>
  );
}

mountWidget(PlanUsage);
