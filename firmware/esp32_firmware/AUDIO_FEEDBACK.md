# Fingerprint buzzer feedback

No microSD card or audio module is required. The ESP32 uses the passive buzzer configured by `BUZZER_PIN` in `config.h`.

- Successful fingerprint match: one short, higher-pitched beep.
- Unsuccessful fingerprint scan: two short, lower-pitched beeps.

The feedback functions are in `esp32_firmware.ino` near the hardware-object declarations: `beepSuccess()` and `beepFailure()`. The scan loop calls them after the fingerprint result.

Connect the passive buzzer positive lead to GPIO2 (or change `BUZZER_PIN`) and its negative lead to GND. Use a suitable driver/resistor if required by the buzzer; do not power a high-current buzzer directly from an ESP32 GPIO. This is buzzer feedback, not recorded speech.
