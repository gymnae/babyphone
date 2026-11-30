// Asking for everything a station needs once, at start, from the tap that starts it. Later
// requests (a parent turning the picture on from far away) then never stop at a question on a
// screen nobody is looking at.

/** 'granted' | 'denied' | 'prompt', or 'unknown' where the browser cannot tell (Firefox: camera). */
export async function permissionState(name) {
    try {
        return (await navigator.permissions.query({ name })).state;
    } catch {
        return 'unknown';
    }
}

/**
 * Parent station: notifications (crying, the child's call, connection lost), and the
 * microphone and camera for talking back and the video call. Notifications first and without
 * waiting: some browsers only ask from a tap, and the camera question would use it up.
 * Nothing is recorded: the tracks are stopped as soon as the answer is in.
 */
export async function askParentPermissions() {
    const notify = window.Notification?.permission === 'default'
        ? Notification.requestPermission().catch(() => 'default')
        : Promise.resolve(window.Notification?.permission);
    const [mic, cam] = await Promise.all([permissionState('microphone'), permissionState('camera')]);
    if (mic !== 'granted' || cam !== 'granted') {
        const stream = await navigator.mediaDevices?.getUserMedia({ audio: true, video: true })
            // No camera (a laptop without one): the microphone alone, for talking back.
            .catch(() => navigator.mediaDevices.getUserMedia({ audio: true }))
            .catch(() => null);
        stream?.getTracks().forEach(tr => tr.stop());
    }
    return { notify: await notify };
}
