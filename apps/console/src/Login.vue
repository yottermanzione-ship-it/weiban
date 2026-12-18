<script setup lang="ts">
import { ref } from 'vue';
import Mark from './Mark.vue';
import Glyph from './Glyph.vue';
import type { Gateway, Manager } from './runtime';
import { explain } from './presentation';
const props = defineProps<{ gateway: Gateway; reason: string }>(),
  emit = defineEmits<{ start: [m: Manager] }>();
const account = ref(''),
  password = ref(''),
  reveal = ref(false),
  pending = ref(false),
  issue = ref('');
async function submit() {
  if (pending.value || (!props.gateway.sample && (!account.value.trim() || !password.value)))
    return;
  issue.value = '';
  pending.value = true;
  try {
    emit('start', await props.gateway.signIn(account.value, password.value));
  } catch (e) {
    issue.value = explain(e);
  } finally {
    password.value = '';
    pending.value = false;
  }
}
</script>
<template>
  <main class="login">
    <div class="login-art">
      <div class="product"><Mark />微伴</div>
      <div class="login-copy">
        <p>WEIBAN　/　CONSOLE</p>
        <h1>微伴管理中心</h1>
      </div>
      <svg
        viewBox="0 0 800 560"
        preserveAspectRatio="xMidYMax slice"
        class="coast"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="sea" x2="0" y2="1">
            <stop stop-color="#419987" />
            <stop offset="1" stop-color="#174341" />
          </linearGradient>
          <linearGradient id="sky" x2="0" y2="1">
            <stop stop-color="#102f34" stop-opacity="0" />
            <stop offset="1" stop-color="#62b8a2" />
          </linearGradient>
        </defs>
        <path fill="url(#sky)" d="M0 0H800V360H0Z" />
        <circle cx="531" cy="262" r="58" fill="#f8e2b9" />
        <path
          d="M0 233 106 261 178 258 267 290 409 301 594 239 655 253 800 201V400H0"
          fill="#518f80"
        />
        <path
          d="M0 190 112 235 200 261 236 272 277 313 426 338 605 292 697 288 800 222V402H0"
          fill="#276963"
        />
        <path d="M0 308 116 289 261 345 557 351 690 317 800 298V416H0" fill="#18524e" />
        <path d="M0 354 H800V560H0" fill="url(#sea)" />
        <path
          d="M0 351H790L517 358 622 363 295 361 552 368 314 372 532 380 221 379 394 386 301 390 46 375Z"
          fill="#9fd7b9"
        />
        <path
          d="M0 279 100 303 223 352 330 363 0 382 M800 301 730 335 658 361 459 388 800 383 M0 376 164 390 387 442 72 430 0 450 M800 399 704 401 555 421 501 453 800 437"
          fill="#113f41"
        />
        <path
          d="M0 401 84 420 151 467 285 488 478 560H0Z M800 417 666 439 649 463 329 560H800Z"
          fill="#102f34"
        />
        <path
          d="M302 169q12-7 25 4 10-14 23-11M351 143q10-6 20 3 9-11 21-10"
          fill="none"
          stroke="#bbdfcd"
          stroke-width="2"
        />
        <path d="M414 403 429 373 429 403Z" fill="#f8f5e5" />
        <path d="M433 403V382L444 403" fill="#ef995f" />
        <path d="M408 406H449L443 412H415Z" fill="#123738" />
      </svg>
    </div>
    <div class="login-form">
      <form @submit.prevent="submit">
        <Mark class="login-mark" />
        <h1>管理员登录</h1>
        <p class="muted">使用微伴管理员账号进入工作台</p>
        <div v-if="issue || reason" role="alert" class="notice bad">{{ issue || reason }}</div>
        <template v-if="!gateway.sample"
          ><label
            >登录名<input
              v-model="account"
              name="username"
              autocomplete="username"
              required
              placeholder="请输入登录名"
          /></label>
          <label
            >密码<span class="pass"
              ><input
                v-model="password"
                name="password"
                :type="reveal ? 'text' : 'password'"
                autocomplete="current-password"
                required
                placeholder="请输入密码" /><button
                class="icon"
                type="button"
                :aria-label="reveal ? '隐藏密码' : '显示密码'"
                @click="reveal = !reveal"
              >
                <Glyph :name="reveal ? 'EyeOff' : 'Eye'" /></button></span></label
        ></template>
        <button class="primary login-submit" :disabled="pending">
          <Glyph v-if="pending" class="spin" name="Loader" />{{
            gateway.sample ? '进入本地体验' : pending ? '正在验证…' : '登录'
          }}<Glyph name="ArrowRight" />
        </button>
        <div class="fine center">
          <Glyph name="ShieldCheck" :size="15" />{{
            gateway.sample ? '仅有示例数据，不连接服务器' : '仅限授权人员使用'
          }}
        </div>
      </form>
    </div>
  </main>
</template>
