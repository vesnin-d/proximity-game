// Declare CodeMirror as a global variable injected by the CDN
declare const CodeMirror: any;

const CHANNELS: number[] = [
  3200, 3210, 3220, 3230, 3240, 3250, 3260, 3280, 3290, 3300, 3320, 3330, 3340,
  3350, 3360, 3370, 3380, 3400, 3410, 3420, 3440, 3450, 3460, 3470, 3480, 3490,
  3500, 3520, 3530, 3540, 3560, 3580, 3590, 3600, 3620, 3640, 3680, 3700,
];

interface JammerControl {
  set: (freq: number) => void;
  turnOn: () => void;
  turnOff: () => void;
}

type MeasureRSSI = (freq: number) => Promise<number>;
type Scan = () => Promise<Record<number, number>>;
type UserAlgorithm = (
  measureRSSI: MeasureRSSI,
  jammer: JammerControl,
  scan: Scan,
  channels: number[],
) => Promise<void>;

interface ScheduledTask {
  ticksRemaining: number;
  resolve: (value?: any) => void;
  generator: () => any;
}

interface HighScore {
  username: string;
  score: number;
  mode: string;
}

enum DroneState {
  ACTIVE,
  SWITCHING,
  SYNCING,
}

class DroneJammingGame {
  private totalTime = 30; // Modified dynamically by difficulty
  private timeLeft = 30;
  private jammedTime = 0;

  // Difficulty metrics
  private syncTicksReq = 10;
  private jumpTicksReq = 10;

  private droneFreq = 3200;
  private jammerFreq = 0;
  private jammerIsOn = false;
  private jumpMode: "random" | "proximity" = "proximity";
  private username: string = "Player1";

  private droneState: DroneState = DroneState.ACTIVE;
  private stateTicks = 0;
  private consecutiveJammedTicks = 0;

  private hardwareBusy = false;
  private jammerLockTicks = 0;

  private intervalId: number | null = null;
  private isGameOver = false;
  private tasks: ScheduledTask[] = [];

  // Kinematics State
  private droneX = 50;
  private droneY = 0;
  private driftAngle = 0;
  private wasJammedLastTick = false;

  // DOM Elements
  private droneEl = document.getElementById("drone") as HTMLElement;
  private timeEl = document.getElementById("time-left") as HTMLElement;
  private successRateEl = document.getElementById(
    "success-rate",
  ) as HTMLElement;
  private debugDroneEl = document.getElementById("debug-drone") as HTMLElement;
  private debugStateEl = document.getElementById("debug-state") as HTMLElement;
  private debugJammerEl = document.getElementById(
    "debug-jammer",
  ) as HTMLElement;
  private debugJammerStatusEl = document.getElementById(
    "debug-jammer-status",
  ) as HTMLElement;
  private leaderboardEl = document.getElementById(
    "leaderboard-content",
  ) as HTMLElement;
  private errorConsoleEl = document.getElementById(
    "error-console",
  ) as HTMLElement;

  constructor() {
    this.renderLeaderboard();
    this.reset();
  }

  public start(
    codeString: string,
    mode: "random" | "proximity",
    user: string,
    difficulty: "easy" | "medium" | "hard",
  ) {
    if (this.intervalId) clearInterval(this.intervalId);

    this.clearError();
    this.jumpMode = mode;
    this.username = user || "Anonymous";

    // Set Difficulty Metrics
    switch (difficulty) {
      case "hard":
        this.totalTime = 120;
        this.syncTicksReq = 3; // 0.3s
        this.jumpTicksReq = 3; // 0.3s
        break;
      case "medium":
        this.totalTime = 60;
        this.syncTicksReq = 6; // 0.6s
        this.jumpTicksReq = 6; // 0.6s
        break;
      case "easy":
      default:
        this.totalTime = 30;
        this.syncTicksReq = 10; // 1.0s
        this.jumpTicksReq = 10; // 1.0s
        break;
    }

    this.reset();
    this.droneFreq = CHANNELS[Math.floor(Math.random() * CHANNELS.length)];

    let userLogic: UserAlgorithm;

    try {
      const factory = new Function(codeString);
      userLogic = factory();
    } catch (error: any) {
      this.showError(`Compilation Error (Syntax):\n${error.message}`);
      return;
    }

    const jammerCtrl: JammerControl = {
      set: (f: number) => {
        if (this.jammerLockTicks > 0) {
          throw new Error(
            "HARDWARE LOCK: Cannot change frequency while transmission is locked.",
          );
        }
        this.jammerFreq = f;
      },
      turnOn: () => {
        if (!this.jammerIsOn) {
          this.jammerIsOn = true;
          this.jammerLockTicks = 20;
        }
      },
      turnOff: () => {
        if (this.jammerLockTicks > 0) {
          throw new Error(
            `HARDWARE LOCK: Jammer must remain ON for 2.0s. (${(this.jammerLockTicks * 0.1).toFixed(1)}s remaining)`,
          );
        }
        this.jammerIsOn = false;
      },
    };

    userLogic(
      (f) => this.asyncMeasureRSSI(f),
      jammerCtrl,
      () => this.asyncScan(),
      CHANNELS,
    ).catch((err) => {
      if (!this.isGameOver) {
        this.showError(`Runtime Error:\n${err.message}`);
        this.endGame(true);
      }
    });

    this.intervalId = window.setInterval(() => this.tick(), 100);
  }

  private showError(message: string) {
    this.errorConsoleEl.innerText = message;
    this.errorConsoleEl.style.display = "block";
  }

  private clearError() {
    this.errorConsoleEl.innerText = "";
    this.errorConsoleEl.style.display = "none";
  }

  private reset() {
    this.timeLeft = this.totalTime;
    this.jammedTime = 0;
    this.jammerFreq = 0;
    this.jammerIsOn = false;

    this.droneState = DroneState.ACTIVE;
    this.stateTicks = 0;
    this.consecutiveJammedTicks = 0;
    this.hardwareBusy = false;
    this.jammerLockTicks = 0;

    this.isGameOver = false;
    this.tasks = [];

    // Reset spatial position
    this.droneX = 50;
    this.droneY = 0;
    this.wasJammedLastTick = false;

    this.droneEl.style.left = "50%";
    this.droneEl.style.top = "0%";
    this.droneEl.classList.remove("drone-switching");
    this.updateUI();
  }

  private tick() {
    if (this.isGameOver) return;

    this.timeLeft -= 0.1;
    this.stateTicks++;

    if (this.jammerLockTicks > 0) {
      this.jammerLockTicks--;
    }

    for (let i = this.tasks.length - 1; i >= 0; i--) {
      const task = this.tasks[i];
      task.ticksRemaining--;
      if (task.ticksRemaining <= 0) {
        task.resolve(task.generator());
        this.tasks.splice(i, 1);
      }
    }

    const pastThreshold = this.droneY >= 30; // Must be 30% down the board to be jammed
    const isCurrentlyJammed =
      this.jammerIsOn && this.jammerFreq === this.droneFreq && pastThreshold;

    if (this.droneState === DroneState.SWITCHING) {
      // 0.3s physical hardware switch remains static across all difficulties
      if (this.stateTicks >= 3) {
        this.executeJump();
        this.droneState = DroneState.SYNCING;
        this.stateTicks = 0;
        this.consecutiveJammedTicks = 0;
        this.droneEl.classList.remove("drone-switching");
      }
    } else {
      if (isCurrentlyJammed) {
        this.jammedTime += 0.1;
        this.consecutiveJammedTicks++;
      } else {
        this.consecutiveJammedTicks = 0;
      }

      if (this.droneState === DroneState.SYNCING) {
        if (this.stateTicks >= this.syncTicksReq) {
          this.droneState = DroneState.ACTIVE;
          if (this.consecutiveJammedTicks >= this.jumpTicksReq) {
            this.startSwitching();
          }
        }
      } else if (this.droneState === DroneState.ACTIVE) {
        if (this.consecutiveJammedTicks >= this.jumpTicksReq) {
          this.startSwitching();
        }
      }
    }

    // --- Physical Movement Logic ---
    // Make sure it hits exactly slightly before time expires if flying perfectly straight unjammed
    const speed = 96 / (this.totalTime * 10);
    const isEffectivelyJammed =
      isCurrentlyJammed && this.droneState !== DroneState.SWITCHING;

    if (isEffectivelyJammed) {
      if (!this.wasJammedLastTick) {
        this.driftAngle = Math.random() * 2 * Math.PI;
        this.wasJammedLastTick = true;
      }

      // Drift in random direction with exact same speed
      this.droneX += Math.cos(this.driftAngle) * speed;
      this.droneY += Math.sin(this.driftAngle) * speed;

      if (this.droneX < 5 || this.droneX > 95) {
        this.driftAngle = Math.PI - this.driftAngle;
        this.droneX = Math.max(5, Math.min(95, this.droneX));
      }
      if (this.droneY < 0) {
        this.driftAngle = -this.driftAngle;
        this.droneY = 0;
      }
    } else {
      this.wasJammedLastTick = false;

      // Avoiding Jamming: Resume flying straight towards the target
      const dx = 50 - this.droneX;
      const dy = 95 - this.droneY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance > 0) {
        if (distance < speed) {
          this.droneX = 50;
          this.droneY = 95;
        } else {
          this.droneX += (dx / distance) * speed;
          this.droneY += (dy / distance) * speed;
        }
      }
    }

    // Apply Position
    this.droneEl.style.left = `${this.droneX}%`;
    this.droneEl.style.top = `${this.droneY}%`;
    this.updateUI();

    // Check game termination states
    if (this.droneY >= 90) {
      // Reached Base First
      this.endGame(true);
      return;
    }

    if (this.timeLeft <= 0) {
      // Battery depleted before reaching base
      this.timeLeft = 0;
      this.endGame(false);
    }
  }

  private startSwitching() {
    this.droneState = DroneState.SWITCHING;
    this.stateTicks = 0;
    this.consecutiveJammedTicks = 0;
    this.droneEl.classList.add("drone-switching");
  }

  private scheduleTask<T>(ticks: number, generator: () => T): Promise<T> {
    if (this.hardwareBusy) {
      return Promise.reject(
        new Error(
          "HARDWARE LOCKOUT: Radio peripheral is currently busy. Cannot fire parallel measurements.",
        ),
      );
    }

    this.hardwareBusy = true;

    return new Promise((resolve) => {
      this.tasks.push({
        ticksRemaining: ticks,
        resolve: (val) => {
          this.hardwareBusy = false;
          resolve(val);
        },
        generator,
      });
    });
  }

  private asyncMeasureRSSI(freq: number): Promise<number> {
    return this.scheduleTask(1, () => {
      if (this.jammerIsOn && this.jammerFreq === freq && this.droneY >= 30) {
        return 1500 + Math.random() * 200;
      }
      if (this.droneState === DroneState.SWITCHING || freq !== this.droneFreq) {
        return Math.random() * 5;
      }

      const distanceRatio = Math.max(0, 1 - this.droneY / 95);
      const baseSignal = 100 + (1 - distanceRatio) * 220;
      return baseSignal + (Math.random() * 6 - 3);
    });
  }

  private asyncScan(): Promise<Record<number, number>> {
    return this.scheduleTask(30, () => {
      const results: Record<number, number> = {};
      const distanceRatio = Math.max(0, 1 - this.droneY / 95);

      for (const freq of CHANNELS) {
        if (this.jammerIsOn && this.jammerFreq === freq && this.droneY >= 30) {
          results[freq] = 1500 + Math.random() * 200;
        } else if (
          this.droneState !== DroneState.SWITCHING &&
          freq === this.droneFreq
        ) {
          const baseSignal = 100 + (1 - distanceRatio) * 220;
          results[freq] = baseSignal + (Math.random() * 6 - 3);
        } else {
          results[freq] = Math.random() * 5;
        }
      }
      return results;
    });
  }

  private executeJump() {
    if (this.jumpMode === "random") {
      const available = CHANNELS.filter((c) => c !== this.droneFreq);
      this.droneFreq = available[Math.floor(Math.random() * available.length)];
    } else {
      const minFreq = this.droneFreq - 30;
      const maxFreq = this.droneFreq + 30;
      const available = CHANNELS.filter(
        (c) => c >= minFreq && c <= maxFreq && c !== this.droneFreq,
      );

      if (available.length > 0) {
        this.droneFreq =
          available[Math.floor(Math.random() * available.length)];
      } else {
        this.droneFreq = CHANNELS[Math.floor(Math.random() * CHANNELS.length)];
      }
    }
  }

  private updateUI() {
    // Convert to percentage battery text
    const batteryPercent = (this.timeLeft / this.totalTime) * 100;
    this.timeEl.innerText = `${Math.max(0, batteryPercent).toFixed(0)}% (${Math.max(0, this.timeLeft).toFixed(1)}s)`;

    const successRate =
      (this.jammedTime / (this.totalTime - this.timeLeft)) * 100 || 0;
    this.successRateEl.innerText = isNaN(successRate)
      ? "0"
      : successRate.toFixed(1);

    this.debugDroneEl.innerText = `${this.droneFreq} MHz`;

    if (this.droneY < 30) {
      this.debugStateEl.innerText = "(Out of Range)";
      this.debugStateEl.style.color = "#a4b0be";
    } else if (this.droneState === DroneState.SWITCHING) {
      this.debugStateEl.innerText = "(Switching...)";
      this.debugStateEl.style.color = "#ffa502";
    } else if (this.droneState === DroneState.SYNCING) {
      this.debugStateEl.innerText = "(Syncing...)";
      this.debugStateEl.style.color = "#1e90ff";
    } else {
      this.debugStateEl.innerText = "(Active)";
      this.debugStateEl.style.color = "#2ed573";
    }

    this.debugJammerEl.innerText = this.jammerFreq
      ? `${this.jammerFreq} MHz`
      : `N/A`;

    if (this.jammerLockTicks > 0) {
      this.debugJammerStatusEl.innerText = `ON (LOCKED ${(this.jammerLockTicks * 0.1).toFixed(1)}s)`;
      this.debugJammerStatusEl.style.color = "#ff4757";
    } else {
      this.debugJammerStatusEl.innerText = this.jammerIsOn ? "ON" : "OFF";
      this.debugJammerStatusEl.style.color = this.jammerIsOn
        ? "#2ed573"
        : "#a4b0be";
    }
  }

  private endGame(crashed: boolean) {
    this.isGameOver = true;
    if (this.intervalId) clearInterval(this.intervalId);

    if (crashed) {
      setTimeout(() => {
        alert(`Failure. The base was compromised!`);
      }, 100);
    } else {
      const finalRate = parseFloat(
        ((this.jammedTime / this.totalTime) * 100).toFixed(1),
      );
      this.saveScore(finalRate);

      setTimeout(() => {
        alert(
          `Success! Drone battery depleted.\nScore: ${finalRate}% efficiency.`,
        );
      }, 100);
    }
  }

  private saveScore(score: number) {
    let scores: HighScore[] = JSON.parse(
      localStorage.getItem("drone_jam_scores") || "[]",
    );
    scores.push({ username: this.username, score, mode: this.jumpMode });
    scores.sort((a, b) => b.score - a.score);
    scores = scores.slice(0, 5);
    localStorage.setItem("drone_jam_scores", JSON.stringify(scores));
    this.renderLeaderboard();
  }

  private renderLeaderboard() {
    const scores: HighScore[] = JSON.parse(
      localStorage.getItem("drone_jam_scores") || "[]",
    );
    if (scores.length === 0) {
      this.leaderboardEl.innerHTML =
        '<div style="color: #a4b0be; font-style: italic;">No scores yet.</div>';
      return;
    }

    this.leaderboardEl.innerHTML = scores
      .map(
        (s, i) => `
            <div class="score-row">
                <span>${i + 1}. ${s.username} (${s.mode === "random" ? "R" : "P"})</span>
                <span style="color: var(--accent-green); font-weight: bold;">${s.score}%</span>
            </div>
        `,
      )
      .join("");
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const textArea = document.getElementById("code-input") as HTMLTextAreaElement;
  const editor = CodeMirror.fromTextArea(textArea, {
    mode: "javascript",
    theme: "dracula",
    lineNumbers: true,
    indentUnit: 4,
    matchBrackets: true,
  });

  editor.setValue(`return async function(measureRSSI, jammer, scan, channels) {
    let currentFreq = 0;

    const getNeighbors = (target, spread) => {
        return channels.filter(c => c >= target - spread && c <= target + spread);
    }

    // Phase 1: Heavy Initial Scan
    jammer.turnOff();
    const initResults = await scan();
    let max = 0;
    
    for (const freq of channels) {
        if (initResults[freq] > max) {
            max = initResults[freq];
            currentFreq = freq;
        }
    }

    // Phase 2: Evasion Chase
    while (true) {
        // Ensure jammer is off to scan
        jammer.turnOff();
        let signal = await measureRSSI(currentFreq);
        
        if (signal > 50) {
            // Drone found! Engage jammer.
            jammer.set(currentFreq);
            jammer.turnOn();
            
            // CRITICAL: We must wait for the 2.0s hardware lock to clear
            // before we can turn it off to scan again.
            for(let i = 0; i < 20; i++) {
                await measureRSSI(currentFreq); // Burns 0.1s per loop
            }
        } else {
            // Drone jumped. Sweep proximity window (+/- 30MHz)
            let found = false;
            const neighbors = getNeighbors(currentFreq, 30);
            
            // Wait out the drone's 0.25s hardware switch
            await measureRSSI(neighbors[0]); 
            await measureRSSI(neighbors[0]);

            for (const neighbor of neighbors) {
                let s = await measureRSSI(neighbor);
                if (s > 50) {
                    currentFreq = neighbor;
                    found = true;
                    break;
                }
            }
            
            if (!found) {
                // Failsafe full scan
                const results = await scan();
                max = 0;
                for (const f of channels) {
                    if (results[f] > max) {
                        max = results[f];
                        currentFreq = f;
                    }
                }
            }
        }
    }
}`);

  const game = new DroneJammingGame();
  const startBtn = document.getElementById("start-btn") as HTMLButtonElement;
  const modeSelect = document.getElementById("jump-mode") as HTMLSelectElement;
  const diffSelect = document.getElementById("difficulty") as HTMLSelectElement;
  const usernameInput = document.getElementById("username") as HTMLInputElement;

  startBtn.addEventListener("click", () => {
    game.start(
      editor.getValue(),
      modeSelect.value as "random" | "proximity",
      usernameInput.value.trim(),
      diffSelect.value as "easy" | "medium" | "hard",
    );
  });
});
