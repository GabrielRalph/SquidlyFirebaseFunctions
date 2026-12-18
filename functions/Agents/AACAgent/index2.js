
import { onCall } from "firebase-functions/https";
import { validateData } from "../../Shared/shared";
import { Thread } from "./threads";

const VALIDATORS = [

]

export const onInvokeAgent = onCall(
	{ region: "australia-southeast1", timeoutSeconds: 180 },
	async () => {
        let errors = [];
        if (await validateData(req, VALIDATE_GET_OTP, errors)) {
            let thread = new Thread(id);
            await thread.get();
            await thread.lock()

            await runAgent(thread)

            await thread.update();
            await thread.unlock()
        }
        return {errors};

    }
);
