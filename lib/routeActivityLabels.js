const MODULE_PREFIXES = [
  { prefix: "/accounting", id: "finance", name: "Finance" },
  { prefix: "/sales", id: "sales", name: "Sales" },
  { prefix: "/operations", id: "inventory", name: "Inventory" },
  { prefix: "/logistics", id: "logistics", name: "Logistics" },
  { prefix: "/compliance", id: "compliance", name: "Compliance" },
  { prefix: "/admin", id: "admin", name: "Admin" },
  { prefix: "/settings", id: "settings", name: "Settings" },
  { prefix: "/product", id: "product", name: "Product" },
  { prefix: "/helm-overview", id: "platform", name: "Platform" },
  { prefix: "/helmsman_dashboard", id: "platform", name: "Platform" },
  { prefix: "/activity-center", id: "platform", name: "Platform" },
  { prefix: "/imports", id: "depletions", name: "Depletions" },
  { prefix: "/data-management", id: "depletions", name: "Depletions" },
  { prefix: "/admin", id: "admin", name: "Admin" },
];

function normalizePath(route) {
  const raw = String(route || "")
    .split("?")[0]
    .split("#")[0];
  const trimmed = raw.replace(/\/+$/, "") || "/";
  return trimmed.toLowerCase();
}

export function moduleFromRoute(route) {
  const path = normalizePath(route);
  const hit =
    MODULE_PREFIXES.find(
      (m) => path === m.prefix || path.startsWith(`${m.prefix}/`),
    ) || null;
  if (hit) return { id: hit.id, name: hit.name };
  if (path === "/") return { id: "platform", name: "Platform" };
  return { id: "other", name: "Other" };
}

function isAuthEventType(eventType) {
  const et = String(eventType || "").toLowerCase();
  return et === "login" || et === "logout";
}

/** Login and logout share one module; everything else uses route prefixes. */
export function moduleFromActivityLog(row) {
  if (isAuthEventType(row?.event_type)) {
    return { id: "authorization", name: "Authorization" };
  }
  return moduleFromRoute(row?.route);
}

export function pageFromActivityLog(row) {
  if (isAuthEventType(row?.event_type)) {
    return {
      id: "authorization",
      name: "Authorization",
      route: normalizePath(row?.route) || "/login",
    };
  }
  return pageFromRoute(row?.route);
}

function titleCase(segment) {
  return String(segment || "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function pageFromRoute(route) {
  const path = normalizePath(route);
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return { id: path, name: "Home", route: path };
  const slug = parts[parts.length - 1];
  const name = titleCase(slug);
  return { id: path, name, route: path };
}

export function formatActionLabel(eventType, action) {
  const et = String(eventType || "").toLowerCase();
  const ac = String(action || "").toLowerCase();
  if (et === "login") return "LOGIN SUCCESS";
  if (et === "logout") return "LOGOUT";
  if (et === "page_view" || ac === "view" || ac === "navigate")
    return "PAGE VIEW";
  if (ac === "export" || ac === "download") return "REPORT DOWNLOADED";
  if (ac === "create") return "RECORD CREATED";
  if (ac === "edit" || ac === "update") return "RECORD UPDATED";
  if (ac === "delete") return "RECORD DELETED";
  if (et === "user_action" && action)
    return String(action).replace(/_/g, " ").toUpperCase();
  if (eventType) return String(eventType).replace(/_/g, " ").toUpperCase();
  return "ACTIVITY";
}
