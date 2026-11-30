'use strict';

var page = module.superModule;
var server = require('server');
var Site = require('dw/system/Site');


var BasketMgr = require('dw/order/BasketMgr');
var Transaction = require('dw/system/Transaction');

var COHelpers = require('*/cartridge/scripts/checkout/checkoutHelpers');
var HiPayLogger = require('*/cartridge/scripts/lib/hipay/hipayLogger');
var HipayCustomObject = require('*/cartridge/scripts/lib/hipay/hipayCustomObject');
var Constants = require('*/cartridge/scripts/util/hipayConstants');
var hipayPendingOrderHelper = require('*/cartridge/scripts/lib/hipay/hipayPendingOrderHelper');

/**
 * Session key holding the hosted-payment URL returned by HiPay at PlaceOrder time.
 * It is the only source RenderIFrame reads: the request is never trusted.
 */
var HIPAY_IFRAME_URL_SESSION_KEY = 'hipayIframeUrl';

/**
 * The iframe template prints this value into an `src` attribute, where ISML HTML encoding does
 * not neutralise a `javascript:` scheme. Only an https URL on a HiPay domain, followed by a path,
 * is accepted: the anchors reject the other schemes, protocol-relative URLs, userinfo tricks and
 * lookalike hosts such as `hipay.com.evil.example`, `xhipay.com` or `evil-hipay.com`.
 */
var HIPAY_IFRAME_URL_PATTERN = /^https:\/\/([a-z0-9-]+\.)*(hipay\.com|hipay-tpp\.com)\/[^\s"'<>\\]*$/i;

/**
 * The only template RenderIFrame may render.
 */
var HIPAY_IFRAME_TEMPLATE = 'hipay/hosted/hipayIframe';

server.extend(page);

/**
 *  Handle Ajax payment (and billing) form submit
 */
server.append(
    'SubmitPayment',
    server.middleware.https,
    function (req, res, next) {
        var PaymentMgr = require('dw/order/PaymentMgr');
        var paymentForm = server.forms.getForm('billing');
        var paymentMethodID = paymentForm.paymentMethod.value;
        var creditCardErrors = {};
        var hiPayErrors = {};

        if (!req.form.storedPaymentUUID) {
            if (paymentMethodID === 'CREDIT_CARD' || paymentMethodID === 'HIPAY_CREDIT_CARD') {
                // verify credit card form data
                delete paymentForm.hipayMethodsFields;

                if (!empty(paymentForm.creditCardFields.cardType.value)) {
                    var paymentCard = PaymentMgr.getPaymentCard(paymentForm.creditCardFields.cardType.value);

                    if (!empty(paymentCard) && paymentCard.custom.hipayCVVIgnored) {
                        delete paymentForm.creditCardFields.securityCode;
                    }
                }

                creditCardErrors = COHelpers.validateCreditCard(paymentForm);
            } else if (paymentMethodID === 'HIPAY_IDEAL') {
                hiPayErrors = COHelpers.validateFields(paymentForm.hipayMethodsFields.ideal);
                paymentForm.hipayMethodsFields = paymentForm.hipayMethodsFields.ideal;
            } else if (paymentMethodID === 'HIPAY_GIROPAY') {
                hiPayErrors = COHelpers.validateFields(paymentForm.hipayMethodsFields.giropay);
                paymentForm.hipayMethodsFields = paymentForm.hipayMethodsFields.giropay;
            }
        }

        if (Object.keys(creditCardErrors).length || Object.keys(hiPayErrors).length) {
            // respond with form data and errors
            res.json({
                form: paymentForm,
                fieldErrors: [creditCardErrors, hiPayErrors],
                serverErrors: [],
                error: true
            });
        }

        this.on('route:BeforeComplete', function (req, res) { // eslint-disable-line no-shadow
            var currentBasket = BasketMgr.getCurrentBasket();

            var billingData = res.getViewData();

            // Init flag saveCardChecked (depending on the storedPaymentUUID)
            if (billingData.storedPaymentUUID) {
                req.session.raw.custom.saveCardChecked = false;
            } else {
                req.session.raw.custom.saveCardChecked = billingData.saveCard;
            }

            Transaction.wrap(function () {
                if (empty(currentBasket.customerEmail) && !empty(req.currentCustomer.profile)) {
                    currentBasket.setCustomerEmail(req.currentCustomer.profile.email);
                }
            });
        });

        return next();
    }
);


server.replace('PlaceOrder', server.middleware.https, function (req, res, next) {
    var OrderMgr = require('dw/order/OrderMgr');
    var Resource = require('dw/web/Resource');
    var URLUtils = require('dw/web/URLUtils');
    var basketCalculationHelpers = require('*/cartridge/scripts/helpers/basketCalculationHelpers');
    var hooksHelper = require('*/cartridge/scripts/helpers/hooks');
    var Logger = require('dw/system/Logger');
    var array = require('*/cartridge/scripts/util/array');

    var currentBasket = BasketMgr.getCurrentBasket();
    var saveCardChecked = req.session.raw.custom.saveCardChecked;

    if (!currentBasket) {
        res.json({
            error: true,
            cartError: true,
            fieldErrors: [],
            serverErrors: [],
            redirectUrl: URLUtils.url('Cart-Show').toString()
        });

        return next();
    }

    if (req.session.privacyCache.get('fraudDetectionStatus')) {
        res.json({
            error: true,
            cartError: true,
            redirectUrl: URLUtils.url('Error-ErrorCode', 'err', '01').toString(),
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });

        return next();
    }

    var validationOrderStatus = hooksHelper('app.validate.order', 'validateOrder', currentBasket, require('*/cartridge/scripts/hooks/validateOrder').validateOrder);

    if (validationOrderStatus.error) {
        res.json({
            error: true,
            errorMessage: validationOrderStatus.message
        });

        return next();
    }

    // Check to make sure there is a shipping address
    if (currentBasket.defaultShipment.shippingAddress === null) {
        res.json({
            error: true,
            errorStage: {
                stage: 'shipping',
                step: 'address'
            },
            errorMessage: Resource.msg('error.no.shipping.address', 'checkout', null)
        });

        return next();
    }

    // Check to make sure billing address exists
    if (!currentBasket.billingAddress) {
        res.json({
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'billingAddress'
            },
            errorMessage: Resource.msg('error.no.billing.address', 'checkout', null)
        });

        return next();
    }

    // Calculate the basket
    Transaction.wrap(function () {
        basketCalculationHelpers.calculateTotals(currentBasket);
    });

    // Re-validates existing payment instruments
    var validPayment = COHelpers.validatePayment(req, currentBasket);

    if (validPayment.error) {
        res.json({
            error: true,
            errorStage: {
                stage: 'payment',
                step: 'paymentInstrument'
            },
            errorMessage: Resource.msg('error.payment.not.valid', 'checkout', null)
        });
        return next();
    }

    // Re-calculate the payments.
    var calculatedPaymentTransactionTotal = COHelpers.calculatePaymentTransaction(currentBasket);

    if (calculatedPaymentTransactionTotal.error) {
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });

        return next();
    }

    // Creates a new order.
    var order = COHelpers.createOrder(currentBasket);

    if (!order) {
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });

        return next();
    }

    /**
     * Stores the PayPal V2 order ID from the request form into the session when the
     * PayPal V2 button is placed on the 'placeOrder' stage.
     * This order ID is necessary for further processing of the PayPal V2 payment.
     */
    if (req.form && req.form.paypalOrderID) {
        session.forms.billing.paypalV2OrderID.value = req.form.paypalOrderID;
    }

    // Check if the Card exists in the list of PaymentInstruments Only for Customer Authenticated
    if (req.currentCustomer && !empty(req.currentCustomer.wallet)) {
        var incrementAttempt = false;
        var basketPaymentInstrument = currentBasket.getPaymentInstruments()[0];
        var paymentInstruments = req.currentCustomer.wallet.paymentInstruments;
        var paymentInstrument = array.find(paymentInstruments, function (item) {
            return item.UUID === basketPaymentInstrument.UUID;
        });

        if (saveCardChecked && !paymentInstrument) {
            incrementAttempt = true;
        }
        // If Card not exist in the list of PaymentInstruments : Incrementing the attempts (Create Custom Object for attempts)
        var varCustomer = currentBasket.customer;
        var writeToCustomObject = varCustomer.isAuthenticated() && varCustomer.isRegistered() && incrementAttempt;
        if (writeToCustomObject) {
            var params = {
                objName: Constants.OBJ_SAVE_ONE_CLICK,
                data: {
                    customerNo: currentBasket.customerNo,
                    attemptDate: new Date()
                }
            };
            var result = HipayCustomObject.writeToCustomObject(params);
            if (result === Constants.STATUS_ERROR) {
                Logger.error('writeToCustomObject : Fail to add the custom object : ' + params.objName);
            } else {
                Logger.info('writeToCustomObject : Record added for custom object : ' + params.objName);
            }
        }
    }

    // Handles payment authorization
    var log = new HiPayLogger('debug');
    log.debug('Hipay Checkout-PlaceOrder');
    var handlePaymentResult = COHelpers.handlePayments(order, order.orderNo, !empty(req.querystring.uuid) ? req.querystring.uuid : null);

    if (handlePaymentResult.error) {
        res.json({
            error: true,
            errorMessage: !empty(handlePaymentResult.errorMessage) ? handlePaymentResult.errorMessage : Resource.msg('error.technical', 'checkout', null)
        });

        return next();
    }

    if (handlePaymentResult.HiPay) {
        if ((handlePaymentResult.Hosted || handlePaymentResult.API) && !empty(handlePaymentResult.HiPayRedirectURL)) {
            hipayPendingOrderHelper.setPendingHipayOrder(req, order);

            res.json({
                error: false,
                continueUrl: handlePaymentResult.HiPayRedirectURL
            });
        } else if (handlePaymentResult.Iframe) {
            // Keep the URL server-side: putting it on continueUrl would let a crafted request
            // supply its own value to RenderIFrame (PI-6690).
            req.session.privacyCache.set(HIPAY_IFRAME_URL_SESSION_KEY, handlePaymentResult.HiPayRedirectURL);

            res.json({
                error: false,
                continueUrl: URLUtils.url('CheckoutServices-RenderIFrame').toString()
            });
        }
        return next();
    }

    var fraudDetectionStatus = hooksHelper('app.fraud.detection', 'fraudDetection', currentBasket, require('*/cartridge/scripts/hooks/fraudDetection').fraudDetection);

    if (fraudDetectionStatus.status === 'fail') {
        Transaction.wrap(function () { OrderMgr.failOrder(order, true); });

        // fraud detection failed
        req.session.privacyCache.set('fraudDetectionStatus', true);

        res.json({
            error: true,
            cartError: true,
            redirectUrl: URLUtils.url('Error-ErrorCode', 'err', fraudDetectionStatus.errorCode).toString(),
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });

        return next();
    }

    // Places the order
    var placeOrderResult = COHelpers.placeOrder(order, fraudDetectionStatus);

    if (placeOrderResult.error) {
        res.json({
            error: true,
            errorMessage: Resource.msg('error.technical', 'checkout', null)
        });
        return next();
    }

    var HiPayHelper = require('*/cartridge/scripts/lib/hipay/hipayHelper');
    var paymentInstr = HiPayHelper.getOrderPaymentInstrument(order);

    COHelpers.sendConfirmationEmail(order, req.locale.id);

    Transaction.wrap(function () {
        order.custom.hipayTransactionID = paymentInstr.getPaymentTransaction().getTransactionID();
    });
    // Reset usingMultiShip after successful Order placement
    req.session.privacyCache.set('usingMultiShipping', false);

    res.json({
        error: false,
        orderID: order.orderNo,
        orderToken: order.orderToken,
        continueUrl: URLUtils.url('Order-Confirm').toString(),
        sfraVersion: Site.getCurrent().getCustomPreferenceValue('hipaySFRAVersion') // SFRA version greater than or equal to 6 (boolean)
    });

    return next();
});

server.post('RenderIFrame',
    server.middleware.https,
    function (req, res, next) {
        var URLUtils = require('dw/web/URLUtils');

        // The request is ignored entirely. The URL is read from the session once, into a local
        // variable, so the value checked below is the value rendered: a second session read
        // could return something else and reopen the hole (PI-6690).
        var hipayIframeUrl = req.session.privacyCache.get(HIPAY_IFRAME_URL_SESSION_KEY);

        if (typeof hipayIframeUrl !== 'string' || !HIPAY_IFRAME_URL_PATTERN.test(hipayIframeUrl)) {
            res.redirect(URLUtils.url('Checkout-Begin', 'stage', 'payment').toString());

            return next();
        }

        res.render(HIPAY_IFRAME_TEMPLATE, {
            HiPayRedirectURL: hipayIframeUrl
        });

        return next();
    }
);

module.exports = server.exports();
