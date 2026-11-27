"use client";

import React, { useState } from "react";
import { GlassCard } from "@/components/shared/GlassCard";
import { Input } from "@/components/ui/input";
import { ExternalLink, IndianRupee, Receipt, Search } from "lucide-react";

export interface AdminPayment {
  id: string;
  firebase_uid: string;
  amount: number;
  currency: string;
  status: string;
  plan: string | null;
  order_id: string | null;
  transaction_reference: string;
  created_at: string;
  user_email: string | null;
  user_name: string | null;
}

export interface AdminPaymentStats {
  paidOrders: number;
  revenueInr: number;
  paidOrders30d: number;
  revenueInr30d: number;
}

const inr = (n: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n);

/** SQLite CURRENT_TIMESTAMP is "YYYY-MM-DD HH:MM:SS" in UTC. */
function parseDbTime(value: string): Date {
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

export function PaymentsPanel({
  payments,
  stats,
  loading,
}: {
  payments: AdminPayment[];
  stats: AdminPaymentStats | null;
  loading: boolean;
}) {
  const [query, setQuery] = useState("");
  const q = query.toLowerCase().trim();
  const visible = q
    ? payments.filter(
        (p) =>
          (p.user_email || "").toLowerCase().includes(q) ||
          (p.user_name || "").toLowerCase().includes(q) ||
          p.transaction_reference.toLowerCase().includes(q) ||
          (p.order_id || "").toLowerCase().includes(q)
      )
    : payments;

  return (
    <section className="space-y-4">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-extrabold font-heading tracking-tight flex items-center gap-2">
            <Receipt className="w-5 h-5 text-emerald-400" />
            Payments
          </h2>
          <p className="text-xs text-muted-foreground">Razorpay payments applied to accounts (latest 200).</p>
        </div>
        <div className="relative w-full max-w-sm">
          <Search className="absolute left-3.5 top-3.5 w-4 h-4 text-muted-foreground" />
          <Input
            type="text"
            placeholder="Search by email, name or payment ID..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-10 bg-background/50 border-border/60 rounded-xl"
          />
        </div>
      </div>

      {stats && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard label="Total Revenue" value={inr(stats.revenueInr)} />
          <StatCard label="Paid Orders" value={String(stats.paidOrders)} />
          <StatCard label="Revenue (30 days)" value={inr(stats.revenueInr30d)} />
          <StatCard label="Orders (30 days)" value={String(stats.paidOrders30d)} />
        </div>
      )}

      <GlassCard className="p-6 overflow-x-auto">
        {loading ? (
          <p className="py-8 text-center text-xs text-muted-foreground">Loading payments...</p>
        ) : visible.length === 0 ? (
          <p className="py-8 text-center text-xs text-muted-foreground">
            {payments.length === 0 ? "No payments yet." : "No payments match your search."}
          </p>
        ) : (
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border/40 text-muted-foreground uppercase tracking-wider">
                <th className="pb-3 px-3">Date</th>
                <th className="pb-3 px-3">User</th>
                <th className="pb-3 px-3">Plan</th>
                <th className="pb-3 px-3 text-right">Amount</th>
                <th className="pb-3 px-3">Status</th>
                <th className="pb-3 px-3">Payment ID</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/30">
              {visible.map((p) => (
                <tr key={p.id} className="hover:bg-muted/20 transition-colors">
                  <td className="py-3 px-3 text-muted-foreground whitespace-nowrap">
                    {parseDbTime(p.created_at).toLocaleString("en-IN", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </td>
                  <td className="py-3 px-3">
                    <div className="font-semibold text-foreground">{p.user_name || "No Name"}</div>
                    <div className="text-[11px] text-muted-foreground">{p.user_email || "Deleted account"}</div>
                  </td>
                  <td className="py-3 px-3 font-semibold">{p.plan || "—"}</td>
                  <td className="py-3 px-3 text-right font-semibold whitespace-nowrap">{inr(Number(p.amount))}</td>
                  <td className="py-3 px-3">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        p.status === "SUCCESS"
                          ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                          : "bg-muted/40 text-muted-foreground"
                      }`}
                    >
                      {p.status}
                    </span>
                  </td>
                  <td className="py-3 px-3">
                    <a
                      href={`https://dashboard.razorpay.com/app/payments/${encodeURIComponent(p.transaction_reference)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-400 hover:underline"
                    >
                      {p.transaction_reference}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </GlassCard>
    </section>
  );
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <GlassCard className="p-5 flex items-center gap-4">
      <div className="w-12 h-12 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
        <IndianRupee className="w-6 h-6" />
      </div>
      <div>
        <p className="text-xs text-muted-foreground uppercase font-semibold">{label}</p>
        <p className="text-2xl font-extrabold font-heading">{value}</p>
      </div>
    </GlassCard>
  );
}
