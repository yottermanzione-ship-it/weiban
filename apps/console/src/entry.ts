import { createApp } from 'vue';
import App from './App.vue';
import { createGateway } from './live';
import './style.css';
import './surfaces.css';
import './forms.css';
import './responsive.css';
createApp(App, { gateway: createGateway() }).mount('#app');
