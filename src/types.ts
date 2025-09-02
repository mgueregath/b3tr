
export type Auth =
  | { kind: 'password'; password: string }
  | { kind: 'key'; privateKeyPath: string; passphrase?: string };

export type ServerProfile = {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  auth: Auth;
  defaultPath?: string;
};

export type SftpEntry = {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  modified?: number | null;
  permissions?: number | null;
};
