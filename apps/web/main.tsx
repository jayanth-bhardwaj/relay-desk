import { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { manager } from "../../packages/contracts/index.js";
import "./style.css";
type Row = Record<string, any>;
type Membership = { w: string; id: string; name: string; role: string };
type User = { name: string; csrf: string; memberships: Membership[] };
let token = "";
async function api(path: string, method = "GET", data?: Row, version?: number) {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-CSRF-Token"] = token;
    headers["Idempotency-Key"] = crypto.randomUUID();
  }
  if (version) headers["If-Match"] = '"' + version + '"';
  const res = await fetch("/api" + path, {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify(data),
  });
  if (res.status === 204) return;
  const result = await res.json();
  if (!res.ok)
    throw Object.assign(new Error(result.message), { status: res.status });
  return result;
}
function Brand() {
  return (
    <strong className="brand">
      <i />
      Relay Desk
    </strong>
  );
}
const time = (x: string) =>
  new Date(x).toLocaleString("en", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const priorities = ["P1", "P2", "P3", "P4"];
const roles = ["customer", "agent", "manager", "owner"];
const options = (a: string[]) => a.map((x) => <option key={x}>{x}</option>);
function App() {
  const [user, set] = useState<User>(),
    [workspace, choose] = useState<Membership>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(true);
  async function load(data?: Row) {
    wait(true);
    fail("");
    try {
      if (data) await api("/auth/login", "POST", data);
      const me = await api("/me");
      token = me.csrf;
      set(me);
    } catch (e: any) {
      set(undefined);
      if (data || e.status !== 401) fail(e.message);
    } finally {
      wait(false);
    }
  }
  useEffect(() => {
    load();
  }, []);
  async function logout() {
    try {
      await api("/auth/logout", "POST", {});
      set(undefined);
      choose(undefined);
      token = "";
    } catch {
      fail("Sign out failed. Check your connection.");
      choose(undefined);
    }
  }
  if (user && workspace)
    return (
      <Desk
        key={workspace.w}
        m={workspace}
        user={user}
        back={() => {
          choose(undefined);
          load();
        }}
        logout={logout}
      />
    );
  return (
    <main className="entry">
      <section className="poster">
        <Brand />
        <div>
          <small>SUPPORT OPERATIONS</small>
          <h1>
            Every request
            <br />
            has a home<span>.</span>
          </h1>
          <p>One shared inbox for your team, from first reply to resolution.</p>
        </div>
        <svg viewBox="0 0 500 240" aria-hidden="true">
          <path
            d="M-50 200 H135 Q190 200 190 145V110Q190 60 245 60H540"
            fill="none"
            stroke="#65cbbc"
            strokeWidth="3"
            strokeDasharray="8 8"
          />
          {["#fcaf68", "#62d8c2", "#fff8e8"].map((fill, i) => (
            <g
              key={i}
              transform={
                "translate(" +
                (110 + 65 * i) +
                " " +
                (96 - 30 * i) +
                ") rotate(" +
                (12 - 10 * i) +
                " 80 55)"
              }
            >
              <rect
                width="178"
                height="112"
                rx="15"
                fill={fill}
                stroke="#122e34"
                strokeWidth="4"
              />
              <circle cx="32" cy="32" r="11" fill="#173940" />
              <path
                d="M55 32H146M23 65H150M23 83H106"
                stroke="#173940"
                strokeWidth="7"
                strokeLinecap="round"
              />
            </g>
          ))}
        </svg>
      </section>
      <section className="login">
        <div>
          <Brand />
          <h2>{user ? "Choose a workspace" : "Welcome back"}</h2>
          <p>
            {user
              ? "Signed in as " + user.name
              : "Sign in to your support workspace."}
          </p>
          {error && <p role="alert">{error}</p>}
          {user ? (
            <>
              {user.memberships.map((m) => (
                <button className="company" key={m.w} onClick={() => choose(m)}>
                  {m.name}
                  <span>{m.role} →</span>
                </button>
              ))}
              <button onClick={logout}>Sign out</button>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                load(Object.fromEntries(new FormData(e.currentTarget)));
              }}
            >
              <label>
                Email address
                <input
                  type="email"
                  autoComplete="username"
                  name="email"
                  placeholder="you@company.com"
                  required
                />
              </label>
              <label>
                Password
                <input
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                />
              </label>
              <button className="primary" disabled={busy}>
                {busy ? "Connecting…" : "Sign in →"}
              </button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}
function Desk({
  m,
  user,
  back,
  logout,
}: {
  m: Membership;
  user: User;
  back: () => void;
  logout: () => void;
}) {
  const admin = manager(m.role),
    customer = m.role === "customer",
    root = "/workspaces/" + m.w;
  const [tab, view] = useState("Inbox"),
    [rows, list] = useState<Row[]>([]),
    [id, select] = useState(""),
    [detail, show] = useState<Row>(),
    [filters, filter] = useState<Record<string, string>>({}),
    [next, more] = useState(""),
    [tick, refresh] = useState(0),
    [busy, wait] = useState(false),
    [loading, pending] = useState(true),
    [error, fail] = useState(""),
    [extra, put] = useState<Row>({}),
    [drafts, draft] = useState<Record<string, string>>({}),
    [note, internal] = useState(false),
    [ask, request] = useState(false);
  const [dates, setDates] = useState(""),
    [auditFilter, setAudit] = useState(""),
    [auditPage, setPage] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const timer = setInterval(() => refresh((n) => n + 1), 15000);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, []);
  const read = (path: string) => api(root + path);
  function open(value: string) {
    select(value);
    internal(false);
    request(false);
    show(undefined);
    fail("");
    view("Inbox");
  }
  function change(k: string, v: string) {
    filter({ ...filters, [k]: v, cursor: k === "cursor" ? v : "" });
    open("");
  }
  useEffect(() => {
    let live = true;
    async function sync() {
      try {
        const query = new URLSearchParams(filters);
        const [
          page,
          t,
          teams,
          members,
          notices,
          summary,
          audit,
          available,
          policies,
        ] = await Promise.all([
          read("/tickets?" + query),
          id && id !== "new" ? read("/tickets/" + id) : undefined,
          read("/teams"),
          admin ? read("/members") : [],
          read("/notices"),
          tab === "Reports" ? read("/summary?" + dates) : null,
          tab === "Reports"
            ? read(
                "/audit?" +
                  dates +
                  "&action=" +
                  auditFilter +
                  "&cursor=" +
                  auditPage,
              )
            : [],
          tab === "Settings" ? read("/available") : [],
          tab === "Settings" ? read("/policies") : [],
        ]);
        if (live) {
          list(page.items);
          more(page.next_cursor);
          put({ teams, members, notices, summary, audit, available, policies });
          show(t);
          fail((s) => (s.startsWith("Offline") ? "" : s));
        }
      } catch (e: any) {
        if (live) {
          if ([401, 404].includes(e.status)) {
            back();
            return;
          }
          fail(e.status ? e.message : "Offline. Reconnecting…");
        }
      } finally {
        if (live) pending(false);
      }
    }
    sync();
    return () => {
      live = false;
    };
  }, [tick, filters, tab, id, dates, auditFilter, auditPage]);
  async function save(
    path: string,
    b: Row = {},
    method = "POST",
    version?: number,
  ) {
    wait(true);
    fail("");
    try {
      const data = await api(root + path, method, b, version);
      if (!alive.current) return;
      if (path === "/tickets") {
        filter({});
        open(data.id);
      } else if (version) {
        show((old) => ({ ...old, ...data }));
        if (path.endsWith("/messages")) {
          draft({ ...drafts, [key]: "" });
          request(false);
        }
      }
      if (path === "/members/" + m.id) back();
    } catch (e: any) {
      fail(
        e.status ? e.message : "Offline. Your changes could not be confirmed.",
      );
    } finally {
      wait(false);
      refresh((x) => x + 1);
    }
  }
  const t = detail?.id === id ? detail : undefined,
    key = id + (note ? "note" : "reply"),
    action = (suffix: string, b: Row = {}, method = "POST") =>
      save("/tickets/" + id + suffix, b, method, t?.version);
  const editable = t && (admin || customer || t.assignee_id === m.id);
  const teams = (extra.teams || []).map((r: Row) => (
    <option key={r.id} value={r.id}>
      {r.name}
    </option>
  ));
  const go = (s: string) => {
    open("");
    view(s);
  };
  return (
    <div className="desk">
      <header>
        <Brand />
        <button onClick={back}>{m.name} ⌄</button>
        <div className="spacer" />
        <span>
          {user.name} · {m.role}
        </span>
        <button onClick={logout}>Sign out</button>
      </header>
      <nav>
        {[
          "Inbox",
          "Notices",
          ...(admin ? ["Reports"] : []),
          ...(m.role === "owner" ? ["Settings"] : []),
        ].map((s) => (
          <button
            className={s === tab ? "selected" : ""}
            key={s}
            onClick={() => go(s)}
          >
            {s}
          </button>
        ))}
      </nav>
      {error && (
        <div role="alert">
          {error}{" "}
          <button
            onClick={() => {
              fail("");
              refresh(tick + 1);
            }}
          >
            Refresh
          </button>
        </div>
      )}
      {loading ? (
        <article>Loading workspace…</article>
      ) : tab === "Inbox" ? (
        <main className={"split " + (id ? "opened" : "")}>
          <aside>
            <div className="tools">
              <div className="line">
                <h2>{customer ? "My tickets" : "Inbox"}</h2>
                {customer && (
                  <button className="primary" onClick={() => open("new")}>
                    ＋ New ticket
                  </button>
                )}
              </div>
              <input
                aria-label="Search"
                placeholder="Search by title or number"
                value={filters.q || ""}
                onChange={(e) => change("q", e.target.value)}
              />
              <div className="line">
                {["state", "priority"].map((k) => (
                  <select
                    aria-label={k}
                    value={filters[k] || ""}
                    key={k}
                    onChange={(e) => change(k, e.target.value)}
                  >
                    <option value="">
                      All {k === "state" ? "states" : "priorities"}
                    </option>
                    {options(
                      k === "state"
                        ? ["Open", "Active", "Waiting", "Resolved", "Closed"]
                        : priorities,
                    )}
                  </select>
                ))}
              </div>
              <div className="line">
                {(customer
                  ? ["overdue"]
                  : ["mine", "unassigned", "overdue"]
                ).map((k) => (
                  <button
                    key={k}
                    className={filters[k] ? "selected" : ""}
                    onClick={() =>
                      filter({
                        ...filters,
                        ...(k === "overdue"
                          ? {}
                          : { mine: "", unassigned: "" }),
                        [k]: filters[k] ? "" : "true",
                        cursor: "",
                      })
                    }
                  >
                    {k}
                  </button>
                ))}
              </div>
            </div>
            {!rows.length && <p className="pad">No tickets match this view.</p>}
            {rows.map((r) => (
              <button
                key={r.id}
                className={"row " + (id === r.id ? "active" : "")}
                onClick={() => open(r.id)}
              >
                <div className="line">
                  <small>
                    #{r.number} · {r.state}
                  </small>
                  <small>{time(r.updated)}</small>
                </div>
                <b>{r.title}</b>
                <div>
                  <em className={r.priority}>{r.priority}</em>{" "}
                  {r.owner || "Unassigned"}
                </div>
              </button>
            ))}
            {filters.cursor && (
              <button onClick={() => change("cursor", "")}>First page</button>
            )}
            {next && (
              <button onClick={() => change("cursor", next)}>
                Next page →
              </button>
            )}
          </aside>
          <article>
            <button className="mobile" onClick={() => open("")}>
              ← Inbox
            </button>
            {!id ? (
              <div className="empty">
                <i />
                <h2>Select a ticket</h2>
                <p>Choose a conversation from your inbox.</p>
              </div>
            ) : id === "new" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  save(
                    "/tickets",
                    Object.fromEntries(new FormData(e.currentTarget)),
                  );
                }}
              >
                <h2>New ticket</h2>
                <label>
                  Subject
                  <input name="title" required maxLength={160} />
                </label>
                <label>
                  Team<select name="team_id">{teams}</select>
                </label>
                <label>
                  Priority
                  <select name="priority" defaultValue="P3">
                    {options(priorities)}
                  </select>
                </label>
                <label>
                  Description
                  <textarea required name="body" maxLength={8000} />
                </label>
                <button disabled={busy} className="primary">
                  Create ticket
                </button>
              </form>
            ) : !t ? (
              "Loading conversation…"
            ) : (
              <>
                <small>
                  #{t.number} · {t.state} · {t.owner || "Unassigned"} ·{" "}
                  {t.priority}
                </small>
                <h2>{t.title}</h2>
                <div className="line wrap">
                  {t.targets.map((a: Row) => (
                    <span
                      key={a.id}
                      className={
                        new Date(a.met_at || Date.now()) > new Date(a.due_at)
                          ? "late"
                          : ""
                      }
                    >
                      {a.kind === "reply" ? "First reply" : "Resolution"} ·{" "}
                      {a.met_at
                        ? "Completed " + time(a.met_at)
                        : "Due " + time(a.due_at)}
                    </span>
                  ))}
                </div>
                <fieldset disabled={busy} className="line wrap">
                  {!customer && t.state === "Open" && (
                    <button
                      className="primary"
                      onClick={() => action("/claim")}
                    >
                      Claim ticket
                    </button>
                  )}
                  {admin && !["Resolved", "Closed"].includes(t.state) && (
                    <>
                      <select
                        aria-label="Change priority"
                        value={t.priority}
                        onChange={(e) =>
                          action("", { priority: e.target.value }, "PATCH")
                        }
                      >
                        {options(priorities)}
                      </select>
                      <select
                        aria-label="Assign agent"
                        value={t.assignee_id || ""}
                        onChange={(e) =>
                          action(
                            "",
                            { assignee_id: e.target.value || null },
                            "PATCH",
                          )
                        }
                      >
                        <option value="">Unassigned</option>
                        {extra.members
                          .filter(
                            (x: Row) =>
                              x.id === t.assignee_id ||
                              (x.active &&
                                x.team_id === t.team_id &&
                                x.role === "agent"),
                          )
                          .map((x: Row) => (
                            <option key={x.id} value={x.id}>
                              {x.name}
                            </option>
                          ))}
                      </select>
                    </>
                  )}
                  {editable &&
                    !customer &&
                    ["Active", "Waiting"].includes(t.state) && (
                      <button onClick={() => action("/resolve")}>
                        Resolve
                      </button>
                    )}
                  {editable && t.state === "Resolved" && (
                    <button onClick={() => action("/reopen")}>Reopen</button>
                  )}
                </fieldset>
                {t.messages.map((x: Row) => (
                  <section key={x.id} className={"message " + x.visibility}>
                    <b>{x.name}</b>{" "}
                    <small>
                      {time(x.created)} ·{" "}
                      {x.visibility === "internal" ? "Internal note" : "Public"}
                    </small>
                    <p>{x.body}</p>
                  </section>
                ))}
                {editable && !["Resolved", "Closed"].includes(t.state) && (
                  <fieldset disabled={busy} className={note ? "internal" : ""}>
                    {!customer && (
                      <div className="line">
                        <button
                          className={!note ? "selected" : ""}
                          onClick={() => internal(false)}
                        >
                          Public reply
                        </button>
                        <button
                          className={note ? "selected" : ""}
                          onClick={() => internal(true)}
                        >
                          Internal note
                        </button>
                      </div>
                    )}
                    <textarea
                      aria-label="Message"
                      maxLength={8000}
                      placeholder={
                        note ? "Only visible to staff" : "Write a public reply…"
                      }
                      value={drafts[key] || ""}
                      onChange={(e) =>
                        draft({ ...drafts, [key]: e.target.value })
                      }
                    />
                    <div className="line">
                      {!note && !customer && t.state === "Active" && (
                        <label>
                          <input
                            type="checkbox"
                            checked={ask}
                            onChange={(e) => request(e.target.checked)}
                          />{" "}
                          Request input
                        </label>
                      )}
                      <button
                        className="primary"
                        disabled={!drafts[key]?.trim()}
                        onClick={() =>
                          action("/messages", {
                            body: drafts[key],
                            visibility: note ? "internal" : "public",
                            request_input: !note && ask && t.state === "Active",
                          })
                        }
                      >
                        {note ? "Save internal note" : "Send reply"}
                      </button>
                    </div>
                  </fieldset>
                )}
              </>
            )}
          </article>
        </main>
      ) : (
        <article className="wide">
          <h2>{tab}</h2>
          {tab === "Notices" &&
            (extra.notices.length
              ? extra.notices.map((n: Row, i: number) => (
                  <button className="row" key={i} onClick={() => open(n.id)}>
                    #{n.number} · {n.kind} · {time(n.created)}
                  </button>
                ))
              : "No notifications yet.")}
          {tab === "Reports" && extra.summary && (
            <>
              <form
                className="line wrap"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget),
                    q = new URLSearchParams();
                  for (const k of ["from", "to"])
                    if (f.get(k))
                      q.set(
                        k,
                        f.get(k) +
                          (k === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z"),
                      );
                  setDates(q.toString());
                  setPage("");
                }}
              >
                <label>
                  From (UTC)
                  <input type="date" name="from" />
                </label>
                <label>
                  Through (UTC)
                  <input type="date" name="to" />
                </label>
                <button>Apply dates</button>
              </form>
              <div className="metrics">
                {Object.entries(extra.summary)
                  .filter(([k]) => k !== "failures")
                  .map(([k, v]) => (
                    <div key={k}>
                      {k.replaceAll("_", " ")}
                      <h2>{String(v ?? "—")}</h2>
                    </div>
                  ))}
              </div>
              <h3>Delivery issues</h3>
              {extra.summary.failures?.map((x: Row) => (
                <p key={x.id}>
                  {x.kind} · {x.state} · {x.attempts} attempts · {x.id}
                </p>
              )) || "No pending retries or failures."}
              <h3>Recent activity</h3>
              <select
                aria-label="Audit action"
                value={auditFilter}
                onChange={(e) => {
                  setAudit(e.target.value);
                  setPage("");
                }}
              >
                <option value="">All actions</option>
                {options([
                  "create",
                  "claim",
                  "public",
                  "internal",
                  "update",
                  "resolve",
                  "reopen",
                  "closed",
                  "requeued",
                  "breach",
                  "member_added",
                  "member_changed",
                  "policy_P1",
                  "policy_P2",
                  "policy_P3",
                  "policy_P4",
                ])}
              </select>
              {extra.audit.map((a: Row) => (
                <p key={a.id}>
                  {time(a.created)} · {a.action} · {a.actor} · {a.entity}
                </p>
              ))}
              {auditPage && <button onClick={() => setPage("")}>Latest</button>}
              {extra.audit.length === 25 && (
                <button
                  onClick={() => {
                    const a = extra.audit.at(-1);
                    setPage(
                      btoa(a.stamp + "|" + a.id)
                        .replaceAll("+", "-")
                        .replaceAll("/", "_")
                        .replace(/=+$/, ""),
                    );
                  }}
                >
                  Older events
                </button>
              )}
            </>
          )}
          {tab === "Settings" && extra.available && (
            <fieldset disabled={busy}>
              <h3>Memberships</h3>
              {[...extra.members, ...(extra.available.length ? [{}] : [])].map(
                (x: Row) => (
                  <form
                    className="line wrap"
                    key={x.id || "add"}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const d = Object.fromEntries(
                        new FormData(e.currentTarget),
                      );
                      save(
                        "/members" + (x.id ? "/" + x.id : ""),
                        {
                          ...d,
                          team_id: d.role === "agent" ? d.team_id : null,
                        },
                        x.id ? "PATCH" : "POST",
                      );
                    }}
                  >
                    {x.name || (
                      <select name="user_id">
                        {extra.available.map((u: Row) => (
                          <option key={u.id} value={u.id}>
                            {u.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <select name="role" defaultValue={x.role}>
                      {options(roles)}
                    </select>
                    <select name="team_id" defaultValue={x.team_id}>
                      {teams}
                    </select>
                    <button>{x.id ? "Save" : "Add member"}</button>
                    {x.id && (
                      <button
                        type="button"
                        onClick={() =>
                          save(
                            "/members/" + x.id,
                            { active: !x.active },
                            "PATCH",
                          )
                        }
                      >
                        {x.active ? "Disable" : "Enable"}
                      </button>
                    )}
                  </form>
                ),
              )}
              <h3>Future deadlines · seconds</h3>
              {extra.policies.map((x: Row) => (
                <form
                  className="line wrap"
                  key={x.priority}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const d = new FormData(e.currentTarget);
                    save(
                      "/policies/" + x.priority,
                      {
                        reply: Number(d.get("reply")),
                        resolution: Number(d.get("resolution")),
                      },
                      "PUT",
                    );
                  }}
                >
                  {x.priority}
                  {["reply", "resolution"].map((k) => (
                    <label key={k}>
                      {k}
                      <input
                        type="number"
                        min="1"
                        name={k}
                        required
                        defaultValue={x[k]}
                      />
                    </label>
                  ))}
                  <button>Save policy</button>
                </form>
              ))}
            </fieldset>
          )}
        </article>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
