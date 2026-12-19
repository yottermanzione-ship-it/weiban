import { createApp } from 'vue';
import App from '../src/App.vue';
import { demo } from './gateway';
import '../src/style.css';
import '../src/surfaces.css';
import '../src/forms.css';
import '../src/responsive.css';
createApp(App, { gateway: demo() }).mount('#app');
