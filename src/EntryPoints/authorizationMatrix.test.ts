import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createJwt,
  initKeyStore,
  type SessionUser,
} from "@variamosple/variamos-security";
import cookieParser from "cookie-parser";
import express, { Router } from "express";
import multer from "multer";
import supertest from "supertest";
import { mock, mockDeep } from "vitest-mock-extended";
import type { AccessCheck } from "#src/Domain/AccessControl/AccessCheck.js";
import { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import { AccountLockoutPolicy } from "#src/Domain/User/Entity/AccountLockoutPolicy.js";
import { AccountLockout } from "#src/Domain/User/Service/AccountLockoutService.js";
import { webSettingsFromEnv } from "#src/webSettings.js";
import { createBaseRouter } from "./index.js";
import type { AccessGuard } from "./requireAccess.js";

/*
 * Authorization of every route, with the real variamos_security (T-17 lot 2,
 * TST-BACK-01). The other router tests replace hasPermissions with a stub that
 * lets everything through: only this file fails when a route loses its
 * permission, gets the wrong one, or a new route is left unguarded.
 */

/** Any signed-in account, whatever its permissions. */
const SIGNED_IN = "signed-in";

/** Routes as declared ("METHOD /path"), with the permission(s) they require. */
const GUARDED: Record<string, string | readonly string[]> = {
  "GET /auth/my-account": "my-account::query",
  "PUT /auth/my-account/information": "my-account::update",
  "GET /auth/my-account/preferences": "my-account::query",
  "PUT /auth/my-account/preferences": "my-account::update",
  "PUT /auth/my-account/default-country": "my-account::update",
  "PUT /auth/password-update": "my-account::update",
  "POST /auth/sign-out-everywhere": "my-account::update",
  "GET /auth/mfa": "my-account::query",
  "POST /auth/mfa/email-code": "my-account::update",
  "POST /auth/mfa/enrollment": "my-account::update",
  "POST /auth/mfa/enrollment/confirm": "my-account::update",
  "POST /auth/mfa/disable": "my-account::update",
  "DELETE /auth/mfa/trusted-devices": "my-account::update",
  "GET /v1/configurations": "configurations::query",
  "POST /v1/configurations": "configurations::create",
  "PUT /v1/configurations/:key": "configurations::update",
  "GET /v1/configurations/scheduled-changes": "configurations::query",
  "POST /v1/configurations/scheduled-changes": "configurations::update",
  "PUT /v1/configurations/scheduled-changes/:id": "configurations::update",
  "POST /v1/configurations/scheduled-changes/:id/cancel":
    "configurations::update",
  "GET /v1/users/:userId/mfa": "users::reset-mfa",
  "DELETE /v1/users/:userId/mfa": "users::reset-mfa",
  "GET /v1/users": "users::query",
  "GET /v1/users/:userId": "users::query",
  "POST /v1/users/:userId/recovery-link": "users::update",
  "PUT /v1/users/:userId/disable": "users::update",
  "PUT /v1/users/:userId/enable": "users::update",
  "DELETE /v1/users/:userId": "users::delete",
  "GET /v1/users/:userId/roles": "users::query",
  "GET /v1/users/:userId/roles/details": "users::query",
  "POST /v1/users/:userId/roles": "roles::assign",
  "DELETE /v1/users/:userId/roles/:roleId": "roles::assign",
  "GET /v1/roles": "roles::query",
  "POST /v1/roles": "roles::create",
  "DELETE /v1/roles/:roleId": "roles::delete",
  "GET /v1/roles/:roleId": "roles::query",
  "PUT /v1/roles/:roleId": "roles::update",
  "GET /v1/roles/:roleId/permissions": "roles::query",
  "POST /v1/roles/:roleId/permissions": "roles::update",
  "DELETE /v1/roles/:roleId/permissions/:permissionId": "roles::update",
  "GET /v1/permissions": "permissions::query",
  "POST /v1/permissions": "permissions::create",
  "DELETE /v1/permissions/:permissionId": "permissions::delete",
  "GET /v1/permissions/:permissionId": "permissions::query",
  "PUT /v1/permissions/:permissionId": "permissions::update",
  "GET /v1/micro-services": "micro-services::query",
  "GET /v1/backups/status": "micro-services::query",
  "GET /v1/background-tasks": "micro-services::query",
  // The details of /health, public no more (INF-14)
  "GET /health/details": "micro-services::query",
  "POST /v1/micro-services/check": "micro-services::query",
  "POST /v1/micro-services/:name/check": "micro-services::query",
  "GET /v1/micro-services/:name/history": "micro-services::query",
  "GET /v1/micro-services/:name/configurations": "micro-services::query",
  "PUT /v1/micro-services/:name/configurations/:key": [
    "micro-services::update",
    "configurations::update",
  ],
  "GET /v1/micro-services/:name/audit-logs": "micro-services::query",
  "PUT /v1/micro-services/:name/scale": "micro-services::update",
  "PUT /v1/micro-services/:microserviceId/start": "micro-services::update",
  "PUT /v1/micro-services/:microserviceId/restart": "micro-services::update",
  "PUT /v1/micro-services/:microserviceId/stop": "micro-services::update",
  "GET /v1/metrics": "metrics::query",
  "GET /v1/metrics/:metricId": "metrics::query",
  "GET /bugs": "bugs::query",
  "GET /bugs/local": "bugs::query",
  "GET /bugs/repos": "bugs::query",
  "GET /bugs/:id/history": "bugs::query",
  "POST /bugs/:id/status": "bugs::update",
  "POST /bugs/:id/restore": "bugs::update",
  "POST /bugs/:id/reject": "bugs::update",
  "POST /bugs/sync": "bugs::sync",
  "POST /bugs/:id/attachments": "bugs::update",
  "DELETE /bugs/attachments/:id": "bugs::update",
  "POST /bugs/:id/notes": "bugs::update",
  "GET /bugs/:id/notes": "bugs::query",
  "GET /bugs/assignable-users": "bugs::update",
  "PUT /bugs/:id/assignees": "bugs::update",
  "GET /uploads/:name": "bugs::query",
  "POST /v1/admin/notifications/dispatch": "admin::notifications::dispatch",
  "POST /v1/admin/notifications/recipients/count":
    "admin::notifications::dispatch",
  "GET /v1/admin/notifications/recipients/users":
    "admin::notifications::dispatch",
  "GET /v1/admin/notifications/recipients/roles":
    "admin::notifications::dispatch",
  "GET /v1/activity-logs": "activity-logs::query",
  "GET /v1/access-logs": "activity-logs::query",
  "POST /v1/visits": SIGNED_IN,
  "GET /v1/countries": SIGNED_IN,
  "GET /v1/notifications/access-token": SIGNED_IN,
};

/** Routes open without a session, each for a stated reason. */
const PUBLIC = new Set([
  // Signing in, out and up, and the recovery of a password
  "POST /auth/sign-in",
  "GET /auth/sign-in/mfa",
  "POST /auth/sign-in/mfa",
  "POST /auth/sign-up",
  "POST /auth/logout",
  "POST /auth/google/callback",
  "POST /auth/guest/sign-in",
  "POST /auth/forgot-password",
  "POST /auth/reset-password",
  "POST /auth/verify-token",
  "GET /auth/password-policy",
  // Reads its own token; answers 401 itself without one
  "GET /auth/session-info",
  // Where to go after signing in
  "POST /auth/redirects",
  // Bug reports may come from anyone; limited per address
  "POST /bugs",
  "GET /bugs/categories",
  // The menu of the shared header, shown before signing in
  "GET /v1/configurations/menu",
  // The site name of the browser tabs, before signing in (EV-87 lot 2)
  "GET /v1/configurations/public",
  // Monitoring
  "GET /health",
  "GET /version",
]);

/**
 * Routes under the role hierarchy, with the check they ask for and the body
 * that reaches it (EV-144 lot 1, FEB-02, FEB-20): a route that loses its
 * guard, or reads another id than its handler, fails here.
 */
const HIERARCHY: Record<
  string,
  { kind: AccessCheck["kind"]; body?: object; check?: object }
> = {
  "POST /v1/users/:userId/recovery-link": { kind: "recovery-link" },
  "PUT /v1/users/:userId/disable": { kind: "disable-account" },
  "PUT /v1/users/:userId/enable": { kind: "enable-account" },
  "DELETE /v1/users/:userId": { kind: "delete-account" },
  // EV-144 lot 3 (AUTH-12): reading follows the hierarchy too
  "GET /v1/users/:userId/mfa": { kind: "reset-mfa" },
  "DELETE /v1/users/:userId/mfa": { kind: "reset-mfa" },
  "POST /v1/users/:userId/roles": {
    kind: "assign-role",
    body: { roleId: 7 },
  },
  "DELETE /v1/users/:userId/roles/:roleId": { kind: "remove-role" },
  "PUT /v1/roles/:roleId": { kind: "update-role", body: { name: "Tester" } },
  "DELETE /v1/roles/:roleId": { kind: "delete-role" },
  "POST /v1/roles/:roleId/permissions": {
    kind: "add-permission",
    body: { permissionId: 7 },
  },
  "DELETE /v1/roles/:roleId/permissions/:permissionId": {
    kind: "remove-permission",
  },
  "PUT /v1/permissions/:permissionId": {
    kind: "update-permission",
    body: { name: "users::query" },
  },
  "DELETE /v1/permissions/:permissionId": { kind: "delete-permission" },
  // EV-144 lot 2 (AUTH-22): checked by the key the setting has
  "POST /v1/configurations": {
    kind: "change-setting",
    body: { key: "security.lockout.max_attempts", value: 5, type: "number" },
    check: { key: "security.lockout.max_attempts" },
  },
  "PUT /v1/configurations/:key": {
    kind: "change-setting",
    body: { value: 5 },
    check: { key: "7" },
  },
  "POST /v1/configurations/scheduled-changes": {
    kind: "change-setting",
    body: { key: "security.lockout.max_attempts" },
    check: { key: "security.lockout.max_attempts" },
  },
  "PUT /v1/configurations/scheduled-changes/:id": {
    kind: "change-scheduled-setting",
    check: { changeId: 7 },
  },
  "POST /v1/configurations/scheduled-changes/:id/cancel": {
    kind: "change-scheduled-setting",
    check: { changeId: 7 },
  },
};

/** The account id the requests name in their path. */
const SAMPLE_USER_ID = "3f6c2a1e-8b4d-4e7a-9c5f-1d2e3a4b5c6d";

const PERMISSIONS = [
  ...new Set(
    Object.values(GUARDED)
      .flat()
      .filter((p) => p !== SIGNED_IN),
  ),
];

type Layer = {
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
};
type RouterProto = { use: (...args: unknown[]) => unknown };

const keyOf = (method: string, path: string) =>
  `${method.toUpperCase()} ${path.replace(/\/$/, "") || "/"}`;

/**
 * Builds the real router and lists its routes. Express 5 does not keep the
 * path a sub-router is mounted at, so `use` is watched while building.
 */
function buildRouter(accessGuard: AccessGuard) {
  const proto = Object.getPrototypeOf(
    Object.getPrototypeOf(Router()),
  ) as RouterProto;
  const original = proto.use;
  const mounts = new Map<unknown, { path: string; child: unknown }[]>();
  proto.use = function (this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string") {
      for (const child of args.slice(1)) {
        if (typeof child === "function" && "stack" in child) {
          mounts.set(this, [
            ...(mounts.get(this) ?? []),
            { path: args[0], child },
          ]);
        }
      }
    }
    return original.apply(this, args);
  };
  let router: Router;
  try {
    router = createBaseRouter({
      users: mockDeep(),
      bugs: mockDeep(),
      microServices: mockDeep(),
      roles: mockDeep(),
      mfa: mockDeep(),
      notifications: mockDeep(),
      metrics: mock(),
      permissions: mock(),
      visits: mock(),
      countries: mock(),
      configuration: mock(),
      scheduledConfiguration: mock(),
      upload: multer(),
      uploadsDir: join(tmpdir(), "variamos-auth-matrix-uploads"),
      accessGuard,
      accountLockout: new AccountLockout({
        getPolicy: async () => AccountLockoutPolicy.DEFAULT,
      }),
      accessJournal: mock(),
      journalQuery: mock(),
      health: {
        database: mock(),
        sessionSigning: mock(),
        mail: mock(),
        backgroundTasks: mock(),
      },
      backups: mock(),
      backgroundTasks: mock(),
      sessionCutoffs: mock(),
      settings: webSettingsFromEnv(),
    });
  } finally {
    proto.use = original;
  }

  const routes = new Set<string>();
  // The path a sub-router is mounted on; each mount is used once
  const mountOf = (
    children: { path: string; child: unknown }[],
    handle: unknown,
  ) => {
    const index = children.findIndex((c) => c.child === handle);
    return index >= 0 ? (children.splice(index, 1)[0]?.path ?? "") : "";
  };
  const walk = (current: { stack: Layer[] }, prefix: string) => {
    const children = [...(mounts.get(current) ?? [])];
    for (const layer of current.stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) {
          routes.add(keyOf(method, prefix + layer.route.path));
        }
      } else if (layer.handle.stack) {
        const mount = mountOf(children, layer.handle);
        walk(layer.handle as { stack: Layer[] }, prefix + mount);
      }
    }
  };
  walk(router as unknown as { stack: Layer[] }, "");
  return { router, routes };
}

const account = (permissions: string[]): SessionUser => ({
  id: "operator-1",
  name: "Operator",
  user: "operator",
  email: "operator@example.com",
  roles: ["Tester"],
  permissions,
});

const tokenFor = (permissions: string[]) =>
  createJwt(account(permissions), "localhost");

/** A request to a declared path, its parameters filled with sample ids. */
const send = (
  app: express.Express,
  route: string,
  token?: string,
  body?: object,
): Promise<supertest.Response> => {
  const [method = "", path = ""] = route.split(" ");
  const request = supertest(app)
    [method.toLowerCase() as "get" | "post" | "put" | "delete"](
      path.replace(":userId", SAMPLE_USER_ID).replace(/:[A-Za-z]+/g, "7"),
    )
    .timeout(5000);
  if (token) request.set("Cookie", `authToken=${token}`);
  return body ? request.send(body) : request;
};

/** A token signed by a key the service does not know. */
const foreignToken = (): string => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const signed = `${part({ alg: "RS256" })}.${part({
    sub: "operator-1",
    permissions: PERMISSIONS,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  return `${signed}.${sign("sha256", Buffer.from(signed), privateKey).toString("base64url")}`;
};

describe("authorization of every route (T-17 lot 2)", () => {
  const keyDir = mkdtempSync(join(tmpdir(), "variamos-keys-"));
  const accessGuard = mock<AccessGuard>();
  accessGuard.authorize.mockResolvedValue(new ResponseModel<void>("access"));
  accessGuard.runSerialized = (work) => work();
  const { router, routes } = buildRouter(accessGuard);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(router);
  const tokens: { all: string; none: string; without: Map<string, string> } = {
    all: "",
    none: "",
    without: new Map(),
  };

  // The configuration restores the environment before each test
  // (unstubEnvs): the keys and the token lifetime are stubbed again then
  const keyEnv: Record<string, string> = {};
  const stubKeyEnv = () => {
    for (const [name, value] of Object.entries(keyEnv)) {
      vi.stubEnv(name, value);
    }
  };

  beforeAll(async () => {
    // A key pair of this test only, read the way production reads its own
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const privatePath = join(keyDir, "private.pem");
    const publicPath = join(keyDir, "public.pem");
    writeFileSync(
      privatePath,
      privateKey.export({ type: "pkcs8", format: "pem" }),
    );
    writeFileSync(
      publicPath,
      publicKey.export({ type: "spki", format: "pem" }),
    );
    keyEnv.VARIAMOS_PRIVATE_KEY_PATH = privatePath;
    keyEnv.VARIAMOS_PUBLIC_KEY_PATH = publicPath;
    // Tokens valid for ten minutes, whatever the environment file says
    keyEnv.VARIAMOS_JWT_EXP_IN_SECONDS = "600";
    stubKeyEnv();
    await initKeyStore();

    tokens.all = await tokenFor(PERMISSIONS);
    tokens.none = await tokenFor([]);
    for (const permission of PERMISSIONS) {
      tokens.without.set(
        permission,
        await tokenFor(PERMISSIONS.filter((p) => p !== permission)),
      );
    }
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });

  beforeEach(stubKeyEnv);

  afterAll(() => {
    rmSync(keyDir, { recursive: true, force: true });
  });

  it("knows every declared route, and only those", () => {
    const declared = [...routes].sort((a, b) => a.localeCompare(b));
    const listed = [...Object.keys(GUARDED), ...PUBLIC].sort((a, b) =>
      a.localeCompare(b),
    );

    expect(declared.filter((route) => !listed.includes(route))).toEqual([]);
    expect(listed.filter((route) => !declared.includes(route))).toEqual([]);
  });

  describe.each(Object.entries(GUARDED))("%s", (route, required) => {
    it("refuses a request without a session (401)", async () => {
      expect((await send(app, route)).status).toBe(401);
    });

    if (required === SIGNED_IN) {
      it("lets in any signed-in account", async () => {
        const { status } = await send(app, route, tokens.none);
        expect([401, 403]).not.toContain(status);
      });
      return;
    }

    const needed = Array.isArray(required) ? required : [required];

    for (const permission of needed) {
      it(`refuses an account without ${permission} (403)`, async () => {
        const token = tokens.without.get(permission) as string;
        expect((await send(app, route, token)).status).toBe(403);
      });
    }

    it(`lets in an account with ${needed.join(" + ")} only`, async () => {
      const token = await tokenFor([...needed]);
      const { status } = await send(app, route, token);
      expect([401, 403]).not.toContain(status);
    });
  });

  describe("refuses a token that cannot be trusted (401)", () => {
    const route = "GET /v1/users";

    it("signed by another key", async () => {
      expect((await send(app, route, foreignToken())).status).toBe(401);
    });

    it("whose permissions were changed after signing", async () => {
      const [header, payload = "", signature] = tokens.none.split(".");
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
      const forged = Buffer.from(
        JSON.stringify({ ...claims, permissions: PERMISSIONS }),
      ).toString("base64url");

      expect(
        (await send(app, route, `${header}.${forged}.${signature}`)).status,
      ).toBe(401);
    });

    it("without a signature", async () => {
      const [, payload] = tokens.all.split(".");
      const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
        "base64url",
      );

      expect((await send(app, route, `${header}.${payload}.`)).status).toBe(
        401,
      );
    });

    it("once expired", async () => {
      // Signed an hour ago for 600 seconds: variamos-security (0.1.1 on) takes a
      // negative lifetime as the 900 seconds default, so the clock goes back
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - 3_600_000);
      const expired = await tokenFor(PERMISSIONS).finally(() =>
        vi.useRealTimers(),
      );

      expect((await send(app, route, expired)).status).toBe(401);
    });
  });

  // The body of a refusal by the guards of variamos-security 0.2.0
  // (ADR-0100): the HTTP status as a number, a message, nothing else. The
  // interface decides on the status; this pins the body for the next version
  describe("answers a refusal with the body of the guards (ADR-0100)", () => {
    const route = "GET /v1/users";

    it("401: the status and a message", async () => {
      const { body } = await send(app, route);
      expect(body).toEqual({ errorCode: 401, message: expect.any(String) });
    });

    it("403: the status and a message", async () => {
      const { body } = await send(app, route, tokens.none);
      expect(body).toEqual({ errorCode: 403, message: expect.any(String) });
    });
  });

  describe.each(Object.entries(HIERARCHY))("%s", (route, entry) => {
    const { kind, body, check } = entry;
    it(`asks the role hierarchy for ${kind} on the ids of the path`, async () => {
      accessGuard.authorize.mockClear();

      await send(app, route, tokens.all, body);

      // Every id of the path or the body, as the handler reads it
      const named = (name: string) =>
        route.includes(`:${name}`) || (body !== undefined && name in body);
      const ids = {
        ...(named("userId") && { userId: SAMPLE_USER_ID }),
        ...(named("roleId") && { roleId: 7 }),
        ...(named("permissionId") && { permissionId: 7 }),
      };
      expect(accessGuard.authorize).toHaveBeenCalledExactlyOnceWith(
        "operator-1",
        { kind, ...(check ?? ids) },
      );
    });
  });

  it("lets in the account that holds every permission", async () => {
    const { status } = await send(app, "GET /v1/users", tokens.all);
    expect([401, 403]).not.toContain(status);
  });

  describe("named-account routes refuse guest-only sessions even with matching permissions", () => {
    it.each([
      "GET /auth/mfa",
      "POST /auth/mfa/enrollment",
      "POST /auth/sign-out-everywhere",
      "GET /uploads/:name",
    ])("answers 403 to a Guest token on %s", async (route) => {
      const guestToken = await createJwt(
        {
          ...account(PERMISSIONS),
          roles: ["Guest"],
        },
        "localhost",
      );

      const { status, body } = await send(app, route, guestToken);

      expect(status).toBe(403);
      expect(body).toEqual({ errorCode: 403, message: expect.any(String) });
    });
  });
});
