import { Logger } from 'homebridge';
import { SerialPort } from 'serialport';
import { Socket } from 'net';
import { EventEmitter } from 'events';

export interface ConnectionConfig {
  connectionType: 'serial' | 'tcp';
  serialPath?: string;
  baudRate?: number;
  host?: string;
  port?: number;
  loginRequired?: boolean;
  username?: string;
  password?: string;
}

// Waits between reconnect attempts; the last one repeats until the processor is back.
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000];
const CONNECT_TIMEOUT_MS = 10000;

export class ConnectionHandler extends EventEmitter {
  private connection: SerialPort | Socket | null = null;
  private readonly log: Logger;
  private readonly config: ConnectionConfig;
  private buffer = '';
  private loginPending = false;
  private loginSent = false; 
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private closed = false;

  constructor(config: ConnectionConfig, log: Logger) {
    super();
    this.config = config;
    this.log = log;
  }

  async connect(): Promise<void> {
    if (this.config.connectionType === 'serial') {
      return this.connectSerial();
    } else {
      return this.connectTCP();
    }
  }

  private async connectSerial(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.log.info(`Connecting to serial port: ${this.config.serialPath}`);
      
      const port = new SerialPort({
        path: this.config.serialPath!,
        baudRate: this.config.baudRate || 115200,
      });

      port.on('open', () => {
        this.log.info('Serial port opened successfully');
        this.connection = port;
        if (this.config.loginRequired && !this.loginSent) {
          this.sendImmediateLogin();
        }
        resolve();
      });

      port.on('error', (err) => {
        this.log.error('Serial port error:', err.message);
        // A port that never opened emits no 'close', so retry from here.
        if (!port.isOpen) {
          this.scheduleReconnect();
        }
        reject(err);
      });

      port.on('data', (data) => {
        this.handleData(data.toString());
      });

      port.on('close', () => {
        this.log.warn('Serial port closed');
        this.handleDisconnect(port);
      });
    });
  }

  private async connectTCP(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.log.info(`Connecting to ${this.config.host}:${this.config.port}`);
      
      const socket = new Socket();
      
      const timeout = setTimeout(() => socket.destroy(new Error('Connection timed out')), CONNECT_TIMEOUT_MS);

      socket.connect(this.config.port!, this.config.host!, () => {
        clearTimeout(timeout);
        this.log.info('TCP connection established');
        // Notices a processor that vanished without closing the connection, e.g. after a power cut.
        socket.setKeepAlive(true, 30000);
        this.connection = socket;
        if (this.config.loginRequired && !this.loginSent) {
          this.sendImmediateLogin();
        }
        resolve();
      });

      socket.on('error', (err) => {
        this.log.error('TCP connection error:', err.message);
        reject(err);
      });

      socket.on('data', (data) => {
        this.handleData(data.toString());
      });

      // 'close' follows every end, error and failed attempt, so reconnecting is handled only here.
      socket.on('close', () => {
        clearTimeout(timeout);
        this.log.warn('TCP connection closed');
        this.handleDisconnect(socket);
      });
    });
  }

  private handleDisconnect(source: SerialPort | Socket): void {
    // A late event from an old connection must not tear down its replacement.
    if (this.connection !== null && this.connection !== source) {
      return;
    }
    const wasConnected = this.connection !== null;
    this.connection = null;
    this.buffer = '';
    this.loginSent = false;
    this.loginPending = false;
    if (wasConnected && !this.closed) {
      this.emit('close');
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) {
      return;
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;
    this.log.info(`Reconnecting in ${delay / 1000}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect()
        .then(() => this.emit('reconnected'))
        .catch((err) => this.log.debug('Reconnect failed:', err.message));
    }, delay);
  }

  private sendImmediateLogin(): void {
    const username = this.config.username || 'lutron';
    const password = this.config.password || 'integration';
    const loginString = `${username}, ${password}\r`; 
    this.writeRaw(loginString);
    this.loginSent = true;
    this.loginPending = true;
    this.log.debug('Sent immediate login string:', loginString.trim());
  }

  private handleData(data: string): void {
    // Reset the backoff once the session is usable. A rejected login is also a reply, so it doesn't count.
    if (!this.config.loginRequired || data.toLowerCase().includes('login successful')) {
      this.reconnectAttempt = 0;
    }
    this.buffer += data;
    
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    
    lines.forEach(line => {
      const trimmed = line.trim();
      if (trimmed) {
        // --- ADDED CHECK HERE ---
        // Ignore the Lutron prompts from the logs
        if (trimmed === 'LNET>' || trimmed === 'Lutron HomeWorks >') {
          return; 
        }
        // --- END ADDED CHECK ---

        if (trimmed.toLowerCase().includes('login successful')) {
          this.log.info('Login successful');
          this.loginPending = false;
          this.emit('ready');
        } else if (trimmed.toLowerCase().includes('login incorrect')) {
          this.log.error('Login failed - check username and password');
          this.emit('error', new Error('Login incorrect'));
        } else if (!this.loginPending) {
          this.emit('data', trimmed);
        }
      }
    });
  }
  
  private writeRaw(data: string): void {
    if (!this.connection) {
      this.log.error('Cannot write - not connected');
      return;
    }
    if (this.config.connectionType === 'serial') {
      (this.connection as SerialPort).write(data);
    } else {
      (this.connection as Socket).write(data);
    }
  }


  write(data: string): void {
    if (!this.connection) {
      this.log.error('Cannot write - not connected');
      return;
    }

    const ending = '\r\n';
    
    if (this.config.connectionType === 'serial') {
      (this.connection as SerialPort).write(data + ending);
    } else {
      (this.connection as Socket).write(data + ending);
    }
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connection) {
      if (this.config.connectionType === 'serial') {
        (this.connection as SerialPort).close();
      } else {
        (this.connection as Socket).end();
      }
      this.connection = null;
    }
  }

  isConnected(): boolean {
    if (!this.connection) {
      return false;
    }
    
    if (this.config.connectionType === 'serial') {
      return (this.connection as SerialPort).isOpen;
    } else {
      return !(this.connection as Socket).destroyed;
    }
  }
}
