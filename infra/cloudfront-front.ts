import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

/**
 * Puts CloudFront in front of the gateway as its only entry point.
 *
 * Uses a CloudFront **VPC origin**, so the ALB is created as `internal` and never
 * gets a public IP at all. CloudFront reaches it through an elastic network
 * interface it places inside the VPC. That is stronger than the usual
 * "public ALB restricted to CloudFront's IP ranges" pattern, which leaves the ALB
 * publicly routable and needs a shared secret header to stop *other* CloudFront
 * distributions from reaching it.
 *
 * Trade-offs worth knowing:
 *
 * - CloudFront itself is public. This makes the ALB unreachable directly, but it does
 *   not authenticate callers, so the gateway's own auth (admin password, virtual keys,
 *   OIDC) is what protects it. Add a WAF IP set or geo restriction on the distribution
 *   if you also want network-level restriction.
 * - CloudFront to origin runs over plain HTTP unless the ALB has a TLS certificate,
 *   which requires a custom domain. The hop is inside the VPC.
 * - VPC origin creation can take up to 15 minutes on first deploy.
 */
/**
 * AWS-managed prefix list holding CloudFront's origin-facing address ranges.
 * Global list, but the id is per-region; this is the us-east-1 id.
 * Look it up with:
 *   aws ec2 describe-managed-prefix-lists \
 *     --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing
 */
const CLOUDFRONT_ORIGIN_FACING_PREFIX_LIST = 'pl-3b927c52';

export interface CloudFrontFrontProps {
  /** The (internal) load balancer to use as the origin. */
  loadBalancer: elbv2.IApplicationLoadBalancer;
  /** Listener port on the ALB. */
  originPort: number;
  /** True when the ALB listener terminates TLS (i.e. a certificate is configured). */
  originHttps?: boolean;
}

export interface CloudFrontFront {
  distribution: cloudfront.Distribution;
}

export function addCloudFrontFront(
  scope: Construct,
  props: CloudFrontFrontProps,
): CloudFrontFront {
  const origin = origins.VpcOrigin.withApplicationLoadBalancer(props.loadBalancer, {
    protocolPolicy: props.originHttps
      ? cloudfront.OriginProtocolPolicy.HTTPS_ONLY
      : cloudfront.OriginProtocolPolicy.HTTP_ONLY,
    ...(props.originHttps
      ? { httpsPort: props.originPort }
      : { httpPort: props.originPort }),
    // The gateway proxies model inference, so a response can legitimately take far
    // longer than CloudFront's 30s default. 120s is the maximum without a quota
    // increase. This bounds both the wait for the first byte and the gap between
    // packets of a streaming (SSE) response.
    readTimeout: cdk.Duration.seconds(120),
    keepaliveTimeout: cdk.Duration.seconds(60),
  });

  const distribution = new cloudfront.Distribution(scope, 'CloudFront', {
    comment: 'CCAG gateway - only entry point; ALB is internal',
    defaultBehavior: {
      origin,
      // This is an API, not a website. Caching any of it would serve one developer's
      // response to another and break the portal's authenticated views.
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      // Forward everything the client sent (auth headers, anthropic-beta,
      // anthropic-version, query strings, cookies) except Host, which has to remain
      // the origin's for the ALB to route correctly.
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      // The gateway serves POST (/v1/messages), plus PUT/DELETE on the admin API.
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      // Leave response bodies alone: compression buffers, which works against
      // server-sent events arriving incrementally.
      compress: false,
    },
    httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    enableLogging: false,
  });

  // Lock the ALB security group to CloudFront, replacing the 0.0.0.0/0 rule the ECS
  // pattern adds by default.
  //
  // Counter-intuitively, this has to be the CloudFront *managed prefix list* and not
  // the VPC CIDR, even though the ALB is internal and CloudFront places an ENI inside
  // the VPC. Traffic through a VPC origin still presents CloudFront's public
  // origin-facing addresses to the load balancer, so a VPC-CIDR rule does not match
  // and every request fails with a 504 after the connection attempts time out. This
  // is verified behaviour, and matches the "allow the CloudFront managed prefix list"
  // prerequisite in the VPC origins documentation.
  //
  // The prefix list covers all CloudFront distributions, not just this one. That is
  // acceptable here because the ALB is internal: reaching it requires an ENI inside
  // this VPC, which only our own VPC origin has. On a public ALB this rule alone
  // would let any CloudFront tenant through, and a secret origin header would be
  // needed as well.
  const albSg = props.loadBalancer.connections.securityGroups[0];
  const cfnSg = albSg.node.defaultChild as ec2.CfnSecurityGroup;
  cfnSg.addPropertyOverride('SecurityGroupIngress', [
    {
      SourcePrefixListId: CLOUDFRONT_ORIGIN_FACING_PREFIX_LIST,
      FromPort: props.originPort,
      ToPort: props.originPort,
      IpProtocol: 'tcp',
      // EC2 restricts rule descriptions to a-zA-Z0-9 and _-:/()#,@[]+=&;{}!$*
      // so plain ASCII punctuation only.
      Description: 'CloudFront origin-facing ranges only',
    },
  ]);

  new cdk.CfnOutput(scope, 'CloudFrontUrl', {
    value: `https://${distribution.distributionDomainName}`,
    description:
      'Public entry point for the gateway. The ALB is internal and cannot be reached directly.',
  });
  new cdk.CfnOutput(scope, 'CloudFrontDistributionId', {
    value: distribution.distributionId,
  });

  return { distribution };
}
