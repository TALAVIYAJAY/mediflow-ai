"use client";

import React, { useState } from "react";
import { Calendar, CheckCircle2, Clock, Stethoscope, Trash2 } from "lucide-react";
import type { Appointment, Doctor } from "./types";

interface AppointmentsViewProps {
  appointments: Appointment[];
  doctors: Doctor[];
  onCancelAppointment: (id: number) => void;
}

export function AppointmentsView({
  appointments,
  doctors,
  onCancelAppointment,
}: AppointmentsViewProps) {
  const [subTab, setSubTab] = useState<"appointments" | "doctors">("appointments");

  return (
    <div className="space-y-5">
      <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-white/[0.04] border border-white/[0.08]">
        <button
          onClick={() => setSubTab("appointments")}
          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
            subTab === "appointments"
              ? "bg-indigo-500 text-white"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <Calendar className="w-3.5 h-3.5" />
          Appointments ({appointments.length})
        </button>
        <button
          onClick={() => setSubTab("doctors")}
          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
            subTab === "doctors"
              ? "bg-indigo-500 text-white"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <Stethoscope className="w-3.5 h-3.5" />
          Doctors ({doctors.length})
        </button>
      </div>

      {subTab === "appointments" ? (
        appointments.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-white/[0.1] bg-[#0d1424]/60 p-12 text-center">
            <Calendar className="w-8 h-8 text-slate-600 mx-auto mb-3" />
            <p className="text-sm font-medium text-slate-200">No appointments yet</p>
            <p className="text-xs text-slate-500 mt-1">
              Open Voice Studio and ask Maya to book a consultation.
            </p>
          </div>
        ) : (
          <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] overflow-hidden">
            {/* Mobile Card Layout */}
            <div className="md:hidden divide-y divide-white/[0.06]">
              {appointments.map((a) => (
                <div key={a.id} className="p-4 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-semibold text-white">
                        {a.patient_name}{" "}
                        <span className="text-xs font-mono text-slate-500">#{a.id}</span>
                      </p>
                      <p className="text-xs text-slate-400">{a.patient_phone}</p>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                        a.status === "CONFIRMED"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-slate-700/60 text-slate-400"
                      }`}
                    >
                      {a.status}
                    </span>
                  </div>
                  <div className="text-xs text-slate-300 space-y-0.5">
                    <p>{a.doctor_name} • {a.specialty}</p>
                    <p className="font-mono text-slate-400">
                      {a.appointment_date} at {a.time_slot}
                    </p>
                    <p className="text-slate-400">{a.reason}</p>
                  </div>
                  {a.status === "CONFIRMED" && (
                    <button
                      onClick={() => onCancelAppointment(a.id)}
                      className="inline-flex items-center gap-1 text-xs text-rose-400 hover:text-rose-300 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Cancel booking
                    </button>
                  )}
                </div>
              ))}
            </div>

            {/* Desktop Table Layout */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-white/[0.02] text-slate-400 border-b border-white/[0.07]">
                  <tr>
                    <th className="py-3.5 px-5 font-medium">ID</th>
                    <th className="py-3.5 px-5 font-medium">Patient</th>
                    <th className="py-3.5 px-5 font-medium">Doctor</th>
                    <th className="py-3.5 px-5 font-medium">Schedule</th>
                    <th className="py-3.5 px-5 font-medium">Reason</th>
                    <th className="py-3.5 px-5 font-medium">Status</th>
                    <th className="py-3.5 px-5 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {appointments.map((a) => (
                    <tr key={a.id} className="hover:bg-white/[0.02] transition">
                      <td className="py-3.5 px-5 font-mono text-slate-400">#{a.id}</td>
                      <td className="py-3.5 px-5">
                        <div className="font-medium text-white">{a.patient_name}</div>
                        <div className="text-[11px] text-slate-500">{a.patient_phone}</div>
                      </td>
                      <td className="py-3.5 px-5">
                        <div className="text-slate-200">{a.doctor_name}</div>
                        <div className="text-[11px] text-slate-500">{a.specialty}</div>
                      </td>
                      <td className="py-3.5 px-5 font-mono text-slate-300">
                        {a.appointment_date} • {a.time_slot}
                      </td>
                      <td className="py-3.5 px-5 text-slate-300">{a.reason}</td>
                      <td className="py-3.5 px-5">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-medium ${
                            a.status === "CONFIRMED"
                              ? "bg-emerald-500/15 text-emerald-300"
                              : "bg-slate-700/60 text-slate-400"
                          }`}
                        >
                          {a.status === "CONFIRMED" && <CheckCircle2 className="w-3 h-3" />}
                          {a.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        {a.status === "CONFIRMED" && (
                          <button
                            onClick={() => onCancelAppointment(a.id)}
                            className="inline-flex items-center gap-1 text-rose-400 hover:text-rose-300 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Cancel
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {doctors.map((d) => (
            <div
              key={d.id}
              className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5 hover:border-indigo-400/30 transition"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="w-10 h-10 rounded-xl bg-indigo-500/15 text-indigo-300 flex items-center justify-center">
                  <Stethoscope className="w-5 h-5" />
                </div>
                <span className="text-[11px] font-mono text-slate-500">ID #{d.id}</span>
              </div>
              <h3 className="text-base font-semibold text-white mt-4">{d.name}</h3>
              <p className="text-xs text-indigo-300 mt-0.5">{d.specialty}</p>
              <p className="text-xs text-slate-400 mt-3 pt-3 border-t border-white/[0.06] flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-slate-500" />
                {d.available_days} • {d.slot_duration_min} min slots
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
