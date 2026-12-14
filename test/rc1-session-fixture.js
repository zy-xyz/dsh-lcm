/** Construct a writable real Session on DSH 0.3.0-rc.1. */
import { Context } from "@deepseek-ai/cordis";
import { buildSessionHeader, checkSessionLog } from "@deepseek-ai/dsh-session";
import { ArraySessionData, SessionDataService } from "@deepseek-ai/dsh-session-data";
import { Session, SessionStore } from "@deepseek-ai/dsh-session-store";
export { SessionStore } from "@deepseek-ai/dsh-session-store";

const services = new WeakMap();

class TestSessionDataService extends SessionDataService {
  async createData(header, options) {
    const checked = checkSessionLog(
      header.id,
      header,
      options.seed ?? [],
      options.inheritedEventCount,
      "detached"
    );
    return new ArraySessionData(checked, this);
  }

  async open() {
    throw new Error("RC1 array fixture does not implement persistence open");
  }
}

function servicesFor(ctx) {
  let value = services.get(ctx);
  if (value !== undefined) return value;
  value = { data: new TestSessionDataService(ctx), sessions: new SessionStore(ctx) };
  services.set(ctx, value);
  return value;
}

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {readonly object[]} seed contiguous RC1 session events
 * @param {string} id
 */
export function createRc1TestSession(ctx, seed, id) {
  const { data, sessions } = servicesFor(ctx);
  const header = buildSessionHeader(id, { createdAt: Date.now(), cwd: "/tmp" });
  const sessionData = new ArraySessionData(
    checkSessionLog(id, header, seed, undefined, "detached"),
    data
  );
  const session = sessions.prepare(sessionData, { mode: "create" });
  sessions.enter(session);
  sessions.announce(session);
  return session;
}

// Detached fixture factories keep existing synchronous worlds synchronous,
// while returning the unmodified official RC1 Session implementation. The real
// store registers its request-header/tool-history states on the data service.
const fixtureContext = new Context();
const fixtureServices = servicesFor(fixtureContext);
await fixtureServices.data.create(buildSessionHeader("rc1-fixture-bootstrap"));

export const SessionFixture = {
  create(id, seed, header, inheritedEventCount) {
    const data = new ArraySessionData(
      checkSessionLog(id, header, seed, inheritedEventCount, "snapshot"),
      fixtureServices.data
    );
    return Session.fromData(data, { mode: "create" });
  },
  fromRestore(id, seed, header, inheritedEventCount, state = "detached") {
    const data = new ArraySessionData(
      checkSessionLog(id, header, seed, inheritedEventCount, state),
      fixtureServices.data
    );
    return Session.fromData(data, { mode: "restore" });
  }
};
