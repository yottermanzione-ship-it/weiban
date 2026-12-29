package app.weiban.data

data class NotificationGuideItem(
    val key: String,
    val title: String,
    val steps: String,
)

/** UI capabilities supplied by app; feature modules do not depend on the platform module. */
data class DeviceNotificationControls(
    val status: String,
    val available: Boolean,
    val enabled: Boolean,
    val busy: Boolean,
    val enable: () -> Unit,
    val disable: () -> Unit,
    val systemSettings: (() -> Unit)? = null,
    val brandLabel: String? = null,
    val diagnosticsSummary: String? = null,
    val guideItems: List<NotificationGuideItem> = emptyList(),
    val channelSettings: (() -> Unit)? = null,
    val batterySettings: (() -> Unit)? = null,
    val autoStartSettings: (() -> Unit)? = null,
    val sendLocalTestNow: (() -> Unit)? = null,
    val sendLocalTestDelayed: (() -> Unit)? = null,
    val testNoticeStatus: String? = null,
)
