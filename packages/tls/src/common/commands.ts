/**
 * The commands to show a person. PiPulse runs under Compose: reading works in the server
 * container; anything that changes the CA or the mode needs the sidecar, which holds the key.
 */
export const serverTls = (args: string) => `docker compose exec pipulse pipulse tls ${args}`;
export const sidecarTls = (args: string) =>
  `docker compose run --rm pipulse-tls pipulse tls ${args}`;
