const { debug } = require("firebase-functions/logger");
const { parallelChucks } = require("../Shared/shared.js");
const { endSession } = require("./sessions-end.js");
const { sessionsRef } = require("./shared.js");
const { onSchedule } = require("firebase-functions/scheduler");
const { Usage } = require("../usage.js");
const {onObjectFinalized} = require("firebase-functions/v2/storage");


const SESSION_TIMEOUT_THRESHOLD_MINUTES = 10;
const MAX_CONCURENT = 100;
/**
 * This method is called every 10 minutes to check for
 * sessions that have been dormant for more than the
 * SESSION_TIMEOUT_THRESHOLD_MINUTES.
 * If such sessions are found, they are ended.  
 */
async function watchSessions() {
    const max_ms =  SESSION_TIMEOUT_THRESHOLD_MINUTES * 60 * 1000;
    const usageChecker = new Usage();

    // Get active sessions and init usage checker
    const [activeSessions] = await Promise.all([
        sessionsRef().orderByChild("active").equalTo(true).get(),
        usageChecker.initialise()
    ])

    const now = (new Date()).getTime();

    const results = await parallelChucks(
        Object.entries(activeSessions.val() || {}).map(
            ([sid, data]) => (async () => {
                let active = true;
                try {
                    const {lastDisconnect, connections, hostUID, startTime} = data;
                    const expired = now - (lastDisconnect ?? startTime) > max_ms;
    
                    // If no one is connected and the time since 
                    // last disconnect is past the threshold add
                    // it to the dormant list
                    if (expired && !connections) {
                        active = false;
                        debug(`SESSIONS: WATCH: Ending session ${sid} for user ${hostUID} due to inactivity.`);
                        await endSession(sid);
                    } else {
                        let usage = await usageChecker.getUserUsage(hostUID);
                        let rnow = (new Date()).getTime();
                        let duration = (rnow - startTime) / (1000 * 60); // in minutes
                        
                        // If the usage has been exceeded end the session.
                        if (duration > usage.remaining.minutes) {
                            // end session
                            debug(`SESSIONS: WATCH: Ending session ${sid} for user ${hostUID} as usage will be exceeded.`);
                            active = false;
                            await endSession(sid);
                            
                        // If the usage will be exceeded in the next threshold time, set an alert.
                        } else if ((duration + SESSION_TIMEOUT_THRESHOLD_MINUTES) > usage.remaining.minutes) {
                            // set alert
                            debug(`SESSIONS WATCH: Session ${sid} for user ${hostUID} will exceed usage in the next ${SESSION_TIMEOUT_THRESHOLD_MINUTES} minutes.`);
                            await sessionsRef(sid, "alerts").set(`time: ${Math.round(usage.remaining.minutes - duration)} minutes left`);
                        } 
                    } 
                } catch (e) {
                    debug(`SESSIONS: WATCH: Error processing session ${sid}: ${e}`);
                }
                return active;
            })
        ), MAX_CONCURENT
    )
    debug(`SESSIONS: WATCH: ${results.length} sessions, ${results.filter(Boolean).length} active`);
}

module.exports = {
    watch: onSchedule("*/10 * * * *", async (event) => {
       await watchSessions();
    }),
    watchData: onObjectFinalized({
        region: "australia-southeast1",
    }, async ({data}) => {
        let {name, size} = data;
        if (name.startsWith("session-data")) {
            let sid = name.split("/")[1];
            let hostUID = (await sessionsRef(sid, "hostUID").get()).val();
            debug(`SESSIONS: WATCH: Updating usage for host ${hostUID} for session ${sid} = ${Math.round(size/1e6)}MB.`);
            await Usage.updateUserUsage(hostUID, {storage: 2*size/1e6});
        }
    })
}
  