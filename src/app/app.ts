import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { SessionService } from './core/session.service';
import { HomeComponent } from './home/home.component';
import { SessionViewComponent } from './session/session-view.component';
import { DialogHostComponent } from './ui/dialog-host.component';
import { IconComponent } from './ui/icon.component';

@Component({
  selector: 'app-root',
  imports: [HomeComponent, SessionViewComponent, DialogHostComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  readonly sessions = inject(SessionService);

  shortCwd(cwd: string, home: string) {
    return cwd === home ? '~' : cwd.startsWith(home + '/') ? '~' + cwd.slice(home.length) : cwd;
  }
}
