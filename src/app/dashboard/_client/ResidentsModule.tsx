"use client";

import React from "react";
import styles from "../residents-module.module.css";
import ModalCloseButton from "./ModalCloseButton";

export type ResidentRow = {
  id: string;
  producerName: string;
  showName: string | null;
  showType: "Recorded" | "Live";
  emails: string[];
  roles: string[];
  profilePictureUrl: string | null;
  profilePictureAlt: string | null;
  profileRadioShow: string | null;
  city: string | null;
  about: string | null;
  followLink: string | null;
};

export default function ResidentsModule({ rows }: { rows: ResidentRow[] }) {
  const [residentRows, setResidentRows] = React.useState(rows);
  const [query, setQuery] = React.useState("");
  const [selected, setSelected] = React.useState<ResidentRow | null>(null);
  const closeButtonRef = React.useRef<HTMLButtonElement>(null);
  const panelRef = React.useRef<HTMLElement>(null);
  const previouslyFocusedRef = React.useRef<HTMLElement | null>(null);

  const filteredRows = React.useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return residentRows;
    return residentRows.filter((row) =>
      [row.producerName, row.showName || "", row.showType, ...row.emails]
        .some((value) => value.toLowerCase().includes(normalizedQuery)),
    );
  }, [query, residentRows]);
  const [draft, setDraft] = React.useState<ResidentRow | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState("");

  const saveResident = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected || !draft) return;
    setSaving(true);
    setSaveMessage("");
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/admin/residents", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: selected.id,
          producerName: form.get("producerName"),
          radioShow: form.get("radioShow"),
          city: form.get("city"),
          showType: form.get("showType"),
          sharing: form.get("sharing") === "on",
          about: form.get("about"),
          followLink: form.get("followLink"),
        }),
      });
      const result = (await response.json()) as Partial<ResidentRow> & {
        radioShow?: string | null;
        webflowSync?: "synced" | "failed" | "skipped";
        renamedSystems?: { ftp: boolean; centova: boolean; calendarEvents: number; webflow: boolean } | null;
        error?: string;
      };
      if (!response.ok || !result.roles || !result.showType) throw new Error(result.error || "Resident could not be saved.");
      const updated: ResidentRow = {
        ...selected,
        producerName: result.producerName || selected.producerName,
        showName: result.radioShow ?? null,
        profileRadioShow: result.radioShow ?? null,
        city: result.city ?? null,
        showType: result.showType,
        roles: result.roles,
        about: result.about ?? null,
        followLink: result.followLink ?? null,
      };
      setSelected(updated);
      setDraft(updated);
      setResidentRows((current) => current.map((row) => row.id === updated.id ? updated : row));
      setSaveMessage(
        result.renamedSystems
          ? `Resident renamed everywhere; ${result.renamedSystems.calendarEvents} future Calendar event${result.renamedSystems.calendarEvents === 1 ? "" : "s"} updated.`
          : result.webflowSync === "synced"
          ? "Resident saved and published to Webflow."
          : result.webflowSync === "failed"
            ? "Resident saved, but Webflow could not be updated."
            : "Resident saved. This profile is not linked to Webflow.",
      );
    } catch (error) {
      setSaveMessage(error instanceof Error ? error.message : "Resident could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  React.useEffect(() => {
    if (!selected) return;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSelected(null);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = panelRef.current?.querySelectorAll<HTMLElement>(
        "button, input, select, textarea, [href], [tabindex]:not([tabindex='-1'])",
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      previouslyFocusedRef.current?.focus();
    };
  }, [selected]);

  const openResident = (row: ResidentRow) => {
    previouslyFocusedRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setSelected(row);
    setDraft({ ...row, profileRadioShow: row.profileRadioShow ?? row.showName });
    setSaveMessage("");
  };

  return (
    <div className={styles.workspace}>
      <div className={styles.heading}>
        <div>
          <h1 className={styles.title}>Residents</h1>
          <p className={styles.summary}>{residentRows.length} resident{residentRows.length === 1 ? "" : "s"}</p>
        </div>
        <label className={styles.searchLabel}>
          <span className={styles.visuallyHidden}>Search residents</span>
          <input
            className={styles.search}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search residents"
          />
        </label>
      </div>

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Producer</th>
              <th scope="col">Radio show</th>
              <th scope="col">Type</th>
              <th scope="col">Email address(es)</th>
              <th scope="col">Roles</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.map((row) => (
              <tr key={row.id} className={styles.clickableRow} onClick={() => openResident(row)}>
                <td>
                  <button className={styles.rowButton} type="button" onClick={() => openResident(row)}>
                    {row.producerName}
                  </button>
                </td>
                <td>{row.showName || "—"}</td>
                <td>{row.showType}</td>
                <td>{row.emails.join(", ")}</td>
                <td>{row.roles.map((role) => role.charAt(0).toUpperCase() + role.slice(1)).join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {filteredRows.length === 0 ? (
          <p className={styles.empty} role="status">No residents match “{query}”.</p>
        ) : null}
      </div>

      {selected ? (
        <div className={styles.overlay} role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSelected(null);
          }}>
          <section ref={panelRef} className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="resident-panel-title">
            <header className={styles.profileHero}>
              {selected.profilePictureUrl ? (
                /* Profile pictures are served from Supabase Storage. */
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={selected.profilePictureUrl} alt="" />
              ) : null}
              <h2 id="resident-panel-title" className={styles.panelTitle}>{selected.producerName}</h2>
              <ModalCloseButton ref={closeButtonRef} className={styles.closeButton} onClick={() => setSelected(null)} aria-label="Close resident details" />
            </header>

            <form className={styles.form} onSubmit={saveResident}>
              <label>Resident/public name<input name="producerName" value={draft?.producerName || ""} maxLength={160} required disabled={saving} aria-describedby="resident-name-note" onChange={(event) => setDraft((current) => current ? { ...current, producerName: event.target.value } : current)} /></label>
              <p id="resident-name-note" className={styles.formNote}>Changing this also renames the Webflow profile, FTP folder, Centova playlist, and future Calendar events.</p>
              <label>Radio show<input name="radioShow" value={draft?.profileRadioShow ?? ""} maxLength={160} disabled={saving} onChange={(event) => setDraft((current) => current ? { ...current, profileRadioShow: event.target.value } : current)} /></label>
              <label>City<input name="city" value={draft?.city || ""} maxLength={120} disabled={saving} onChange={(event) => setDraft((current) => current ? { ...current, city: event.target.value } : current)} /></label>
              <label>Type<select name="showType" value={draft?.showType || "Recorded"} disabled={saving} onChange={(event) => setDraft((current) => current ? { ...current, showType: event.target.value as ResidentRow["showType"] } : current)}><option>Recorded</option><option>Live</option></select></label>
              <div className={styles.fieldGroup} role="group" aria-labelledby="resident-email-label" aria-describedby="resident-email-note">
                <div className={styles.fieldHeading}>
                  <span id="resident-email-label">Email address(es)</span>
                  <span className={styles.readOnlyBadge}>Read only</span>
                </div>
                <div className={styles.readOnlyField}>
                  {selected.emails.map((email) => <span key={email}>{email}</span>)}
                </div>
              </div>
              <p id="resident-email-note" className={styles.formNote}>Login email addresses are managed separately.</p>
              <fieldset className={styles.rolesFieldset}>
                <legend>Roles</legend>
                <label><input type="checkbox" checked disabled /> Production</label>
                <label>
                  <input
                    type="checkbox"
                    name="sharing"
                    checked={draft?.roles.includes("sharing") || false}
                    disabled={saving}
                    onChange={(event) => setDraft((current) => current ? { ...current, roles: event.target.checked ? ["production", "sharing"] : ["production"] } : current)}
                  /> Sharing
                </label>
              </fieldset>
              <label>About<textarea name="about" value={draft?.about || ""} maxLength={5000} rows={8} disabled={saving} onChange={(event) => setDraft((current) => current ? { ...current, about: event.target.value } : current)} /></label>
              <label>Follow Link<input name="followLink" type="url" value={draft?.followLink || ""} maxLength={2048} disabled={saving} onChange={(event) => setDraft((current) => current ? { ...current, followLink: event.target.value } : current)} /></label>
              <div className={styles.formActions}>
                <button className={styles.saveButton} type="submit" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
                {saveMessage ? <p role="status" aria-live="polite">{saveMessage}</p> : null}
              </div>
            </form>
          </section>
        </div>
      ) : null}
    </div>
  );
}
